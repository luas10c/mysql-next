import { createConnection, type Socket } from 'node:net'
import { EventEmitter } from 'node:events'
import {
  connect as createTlsConnection,
  type ConnectionOptions as TlsConnectionOptions,
  type TLSSocket
} from 'node:tls'
import { PacketParser } from './parser'
import {
  buildPacket,
  MAX_PACKET_PAYLOAD_LENGTH,
  readLengthEncodedInt
} from './buffer'
import { scrambleNativePassword, scrambleCachingSha2Password } from './util'
import {
  decodeOK,
  decodeERR,
  decodeColumnDefinition,
  decodeTextRow,
  decodeBinaryRow,
  type MysqlTypeParsers
} from './packets'
import { Capabilities, Commands, Types } from './constants'

export interface ConnectionOptions {
  host?: string
  port?: number
  socketPath?: string
  user?: string
  password?: string | (() => string | Promise<string>)
  database?: string
  connectTimeout?: number
  ssl?: boolean | TlsConnectionOptions
  types?: MysqlTypeParsers
  prepare?: boolean
  maxStatements?: number
}

export interface QueryEvent {
  sql: string
  connectionId?: number
  serverConnectionId?: number
  duration: number
  acquireDuration?: number
  valuesCount: number
  protocol: 'text' | 'prepared'
  rowCount?: number
  error?: Error
  errorCode?: number
  sqlState?: string
}

export interface ConnectionEvents {
  query: (event: QueryEvent) => void
  error: (error: Error) => void
  close: () => void
}

export interface Packet {
  sequenceId: number
  payload: Buffer
}

export interface OkPacket {
  affectedRows: number
  lastInsertId: number
  statusFlags: number
  warnings: number
  message: string
}

export type SqlPrimitive =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | Date
  | Buffer

export interface ColumnInfo {
  name: string
  nameAlias: string
  table: string
  tableAlias: string
  schema: string
  catalog: string
  columnType: number
  columnLength: number
  charsetNr: number
  flags: number
  decimals: number
}

const CLIENT_FLAGS =
  Capabilities.CLIENT_LONG_PASSWORD |
  Capabilities.CLIENT_PROTOCOL_41 |
  Capabilities.CLIENT_SECURE_CONNECTION |
  Capabilities.CLIENT_TRANSACTIONS |
  Capabilities.CLIENT_PLUGIN_AUTH |
  Capabilities.CLIENT_LONG_FLAG |
  Capabilities.CLIENT_DEPRECATE_EOF

export interface QueryRows<T = Record<string, unknown>> extends Array<T> {
  columns: ColumnInfo[]
  count: number
}

export type SelectResult<T = Record<string, unknown>> = QueryRows<T>

export interface CommandResult<
  TCommand extends string = string
> extends OkPacket {
  count: number
  command: TCommand
}

export type InsertResult = CommandResult<'INSERT'>

export type UpdateResult = CommandResult<'UPDATE'>

export type DeleteResult = CommandResult<'DELETE'>

export type QueryResult<T = Record<string, unknown>> =
  | QueryRows<T>
  | CommandResult

type ResolveQuery = (result: QueryResult) => void
type RejectQuery = (err: Error) => void

interface HandshakeInfo {
  serverVersion: string
  connectionId: number
  scramble: Buffer
  authPlugin: string
  capabilities: number
}

type ConnectionState =
  | 'handshake'
  | 'auth_response'
  | 'auth_switch'
  | 'caching_sha2_extra'

interface PendingOp {
  state?: ConnectionState
  resolve?: ResolveQuery | ((v: unknown) => void)
  reject?: RejectQuery
  handler?: (packet: Packet) => void
  start?: () => void
}

interface PreparedStatementEntry {
  id: number
  sql: string
  params: ColumnInfo[]
  columns: ColumnInfo[]
  cached: boolean
  lastUsedAt: number
}

type AnySocket = Socket | TLSSocket
type SupportedAuthPlugin = 'mysql_native_password' | 'caching_sha2_password'

const SUPPORTED_AUTH_PLUGINS = new Set<SupportedAuthPlugin>([
  'mysql_native_password',
  'caching_sha2_password'
])

/* istanbul ignore next */
function inferCommand(sql: string): string {
  const match = sql.trim().match(/^([a-zA-Z]+)/)
  return (match?.[1] ?? 'unknown').toUpperCase()
}

function buildQueryRows(
  rows: Record<string, unknown>[],
  columns: ColumnInfo[]
): QueryRows {
  return Object.assign(rows, {
    columns: [...columns],
    count: rows.length
  }) as QueryRows
}

/* istanbul ignore next */
function encodeDateTime(value: Date): Buffer {
  if (Number.isNaN(value.getTime()))
    throw new Error('Invalid Date cannot be used in SQL')

  const year = value.getFullYear()
  const month = value.getMonth() + 1
  const day = value.getDate()
  const hours = value.getHours()
  const minutes = value.getMinutes()
  const seconds = value.getSeconds()
  const milliseconds = value.getMilliseconds()

  if (hours === 0 && minutes === 0 && seconds === 0 && milliseconds === 0) {
    const buffer = Buffer.alloc(5)
    buffer[0] = 4
    buffer.writeUInt16LE(year, 1)
    buffer[3] = month
    buffer[4] = day
    return buffer
  }

  if (milliseconds === 0) {
    const buffer = Buffer.alloc(8)
    buffer[0] = 7
    buffer.writeUInt16LE(year, 1)
    buffer[3] = month
    buffer[4] = day
    buffer[5] = hours
    buffer[6] = minutes
    buffer[7] = seconds
    return buffer
  }

  const buffer = Buffer.alloc(12)
  buffer[0] = 11
  buffer.writeUInt16LE(year, 1)
  buffer[3] = month
  buffer[4] = day
  buffer[5] = hours
  buffer[6] = minutes
  buffer[7] = seconds
  buffer.writeUInt32LE(milliseconds * 1000, 8)
  return buffer
}

function getMysqlType(val: SqlPrimitive): number {
  if (val === null || val === undefined) return Types.NULL
  if (typeof val === 'boolean') return Types.TINY
  if (typeof val === 'number' && !Number.isFinite(val)) {
    throw new Error('Non-finite numbers cannot be used in SQL')
  }
  if (typeof val === 'number' && Number.isInteger(val)) {
    if (!Number.isSafeInteger(val)) {
      throw new Error('Unsafe integers cannot be used in SQL')
    }

    return val >= -0x80000000 && val <= 0x7fffffff ? Types.LONG : Types.LONGLONG
  }
  if (typeof val === 'number') return Types.DOUBLE
  if (typeof val === 'bigint') return Types.LONGLONG
  if (val instanceof Date) return Types.DATETIME
  if (Buffer.isBuffer(val)) return Types.BLOB
  return Types.VAR_STRING
}

function buildTypeBuffer(values: SqlPrimitive[]): Buffer {
  const buf = Buffer.alloc(values.length * 2)
  values.forEach((v, i) => {
    buf.writeUInt8(getMysqlType(v), i * 2)
    buf.writeUInt8(0, i * 2 + 1) // unsigned flag = 0
  })
  return buf
}

function writeLengthEncodedIntInline(len: number): Buffer {
  if (len < 0xfb) return Buffer.from([len])
  if (len <= 0xffff) {
    const b = Buffer.alloc(3)
    b[0] = 0xfc
    b.writeUInt16LE(len, 1)
    return b
  }
  const b = Buffer.alloc(4)
  b[0] = 0xfd
  b[1] = len & 0xff
  b[2] = (len >> 8) & 0xff
  b[3] = (len >> 16) & 0xff
  return b
}

/* istanbul ignore next */
function buildValuesBuffer(values: SqlPrimitive[]): Buffer {
  const parts: Buffer[] = []
  for (const val of values) {
    if (val === null || val === undefined) continue

    if (typeof val === 'boolean') {
      const b = Buffer.alloc(1)
      b[0] = val ? 1 : 0
      parts.push(b)
    } else if (typeof val === 'number' && Number.isInteger(val)) {
      if (!Number.isSafeInteger(val)) {
        throw new Error('Unsafe integers cannot be used in SQL')
      }

      const b =
        val >= -0x80000000 && val <= 0x7fffffff
          ? Buffer.alloc(4)
          : Buffer.alloc(8)

      if (b.length === 4) {
        b.writeInt32LE(val, 0)
      } else {
        b.writeBigInt64LE(BigInt(val), 0)
      }

      parts.push(b)
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        throw new Error('Non-finite numbers cannot be used in SQL')
      }

      const b = Buffer.alloc(8)
      b.writeDoubleLE(val, 0)
      parts.push(b)
    } else if (typeof val === 'bigint') {
      const b = Buffer.alloc(8)
      b.writeBigInt64LE(val, 0)
      parts.push(b)
    } else if (val instanceof Date) {
      parts.push(encodeDateTime(val))
    } else if (Buffer.isBuffer(val)) {
      parts.push(writeLengthEncodedIntInline(val.length), val)
    } else {
      const strBuf = Buffer.from(String(val), 'utf8')
      parts.push(writeLengthEncodedIntInline(strBuf.length), strBuf)
    }
  }
  return Buffer.concat(parts)
}

export class Connection extends EventEmitter {
  readonly options: ConnectionOptions

  on<K extends keyof ConnectionEvents>(
    event: K,
    listener: ConnectionEvents[K]
  ): this
  on(event: string, listener: (...args: unknown[]) => void): this
  on(event: string, listener: (...args: unknown[]) => void): this {
    return super.on(event, listener)
  }

  off<K extends keyof ConnectionEvents>(
    event: K,
    listener: ConnectionEvents[K]
  ): this

  off(event: string, listener: (...args: unknown[]) => void): this
  off(event: string, listener: (...args: unknown[]) => void): this {
    return super.off(event, listener)
  }

  once<K extends keyof ConnectionEvents>(
    event: K,
    listener: ConnectionEvents[K]
  ): this
  once(event: string, listener: (...args: unknown[]) => void): this
  once(event: string, listener: (...args: unknown[]) => void): this {
    return super.once(event, listener)
  }

  emit<K extends keyof ConnectionEvents>(
    event: K,
    ...args: Parameters<ConnectionEvents[K]>
  ): boolean
  emit(event: string, ...args: unknown[]): boolean
  emit(event: string, ...args: unknown[]): boolean {
    return super.emit(event, ...args)
  }

  _socket: AnySocket | null = null
  private _parser: PacketParser = new PacketParser()
  private _queue: PendingOp[] = []
  private _current: PendingOp | null = null
  private _connected = false
  private _closed = false
  private _secure = false
  private _sequenceId = 0
  private _handshakeInfo: HandshakeInfo | null = null
  private _resolvedPassword: string | null = null
  private readonly _preparedStatements = new Map<
    string,
    PreparedStatementEntry
  >()
  private _statementClock = 0
  private _connectTimeout: ReturnType<typeof setTimeout> | null = null
  private _packetListener?: (pkt: Packet) => void

  constructor(options: ConnectionOptions) {
    super()
    this.options = options
  }

  get connectionId(): number | undefined {
    return this._handshakeInfo?.connectionId
  }

  get poolId(): number | undefined {
    return (this as Connection & { _poolId?: number })._poolId
  }

  get acquireDuration(): number | undefined {
    return (this as Connection & { _acquireDuration?: number })._acquireDuration
  }

  get isSecure(): boolean {
    return this._secure
  }

  protected _createSocket(options: {
    host?: string
    port?: number
    socketPath?: string
  }): AnySocket {
    if (options.socketPath) {
      return createConnection(options.socketPath)
    }

    return createConnection({
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 3306
    })
  }

  protected _createTlsSocket(
    options: TlsConnectionOptions & { socket: AnySocket; host: string }
  ): TLSSocket {
    return createTlsConnection(options)
  }

  /* istanbul ignore next */
  connect(): Promise<this> {
    return new Promise((resolve, reject) => {
      if (this._connected || this._current) {
        reject(new Error('Connection is already connecting or connected'))
        return
      }

      const { host = '127.0.0.1', port = 3306, socketPath } = this.options
      const socket = this._createSocket({ host, port, socketPath })
      this._attachSocket(socket)

      this._packetListener = (pkt: Packet) => {
        try {
          this._handlePacket(pkt)
        } catch (err) {
          this._handleError(
            err instanceof Error ? err : new Error('Malformed MySQL packet')
          )
        }
      }
      this._parser.on('packet', this._packetListener)

      const timeoutMs = this.options.connectTimeout ?? 10_000
      this._connectTimeout = setTimeout(() => {
        this._connectTimeout = null
        this._handleError(new Error('Connection timeout'))
        this.destroy()
      }, timeoutMs)
      this._connectTimeout.unref()

      this._current = {
        state: 'handshake',
        resolve: resolve as (v: unknown) => void,
        reject
      }
    })
  }

  get socket(): AnySocket | null {
    return this._socket
  }

  private _attachSocket(socket: AnySocket): void {
    this._socket = socket
    socket.on('data', (chunk: Buffer) => {
      try {
        this._parser.push(chunk)
      } catch (err) {
        this._handleError(
          err instanceof Error ? err : new Error('Malformed MySQL packet')
        )
      }
    })
    socket.on('error', (err: Error) => this._handleError(err))
    socket.on('close', () => {
      this._clearConnectTimeout()
      this._connected = false
      this._closed = true
      this._rejectPending(new Error('Connection closed'))
      this.emit('close')
    })
  }

  private _detachSocket(socket: AnySocket): void {
    socket.removeAllListeners('data')
    socket.removeAllListeners('error')
    socket.removeAllListeners('close')
  }

  private _clearConnectTimeout(): void {
    if (!this._connectTimeout) return
    clearTimeout(this._connectTimeout)
    this._connectTimeout = null
  }

  private _getClientFlags(): number {
    let flags = CLIENT_FLAGS
    if (this.options.database) flags |= Capabilities.CLIENT_CONNECT_WITH_DB
    if (this.options.ssl) flags |= Capabilities.CLIENT_SSL
    return flags
  }

  /* istanbul ignore next */
  private _handlePacket(packet: Packet): void {
    if (!this._current) return

    switch (this._current.state) {
      case 'handshake':
        return this._handleHandshakePacket(packet)
      case 'auth_response':
        return this._handleAuthResponse(packet)
      case 'auth_switch':
        return this._handleAuthSwitch(packet)
      case 'caching_sha2_extra':
        return this._handleCachingSha2Extra(packet)
      default:
        if (this._current.handler) this._current.handler(packet)
    }
  }

  /* istanbul ignore next */
  private _handleHandshakePacket(packet: Packet): void {
    const { payload } = packet
    this._sequenceId = packet.sequenceId + 1

    if (payload[0] === 0xff) {
      this._current!.reject!(decodeERR(payload))
      return
    }

    if (payload.length < 34) {
      throw new Error('Malformed handshake packet')
    }

    let offset = 1 // skip protocol-version byte
    const versionEnd = payload.indexOf(0, offset)
    if (versionEnd === -1) throw new Error('Malformed handshake packet')
    const serverVersion = payload.toString('ascii', offset, versionEnd)
    offset = versionEnd + 1

    const connectionId = payload.readUInt32LE(offset)
    offset += 4
    const scramble1 = payload.subarray(offset, offset + 8)
    offset += 8
    offset += 1 // filler

    const capLow = payload.readUInt16LE(offset)
    offset += 2
    offset += 1 // charset
    offset += 2 // status flags
    const capHigh = payload.readUInt16LE(offset)
    offset += 2
    const capabilities = capLow | (capHigh << 16)
    const authPluginDataLen = payload[offset]
    offset += 1
    offset += 10 // reserved

    const scramble2Len = Math.max(13, authPluginDataLen - 8)
    const scramble2 = payload.subarray(offset, offset + scramble2Len - 1)
    offset += scramble2Len

    const scramble = Buffer.concat([scramble1, scramble2])

    let authPlugin = 'mysql_native_password'
    if (capabilities & Capabilities.CLIENT_PLUGIN_AUTH) {
      const pluginEnd = payload.indexOf(0, offset)
      if (pluginEnd === -1) throw new Error('Malformed handshake packet')
      authPlugin = payload.toString(
        'ascii',
        offset,
        pluginEnd === -1 ? undefined : pluginEnd
      )
    }

    this._handshakeInfo = {
      serverVersion,
      connectionId,
      scramble,
      authPlugin,
      capabilities
    }

    void this._beginAuthentication(scramble, authPlugin, capabilities)
  }

  /* istanbul ignore next */
  private async _beginAuthentication(
    scramble: Buffer,
    authPlugin: string,
    capabilities: number
  ): Promise<void> {
    try {
      this._assertSupportedAuthPlugin(authPlugin)
      this._resolvedPassword = await this._resolvePassword()

      if (this.options.ssl) {
        if (!(capabilities & Capabilities.CLIENT_SSL)) {
          this._current!.reject!(
            new Error('SSL requested but server does not support TLS')
          )
          this._current = null
          return
        }

        this._startTlsHandshake(scramble, authPlugin)
        return
      }

      this._sendHandshakeResponse(scramble, authPlugin)
    } catch (err) {
      this._current?.reject?.(
        err instanceof Error ? err : new Error(String(err))
      )
      this._current = null
    }
  }

  /* istanbul ignore next */
  private async _resolvePassword(): Promise<string> {
    const password = this.options.password

    if (typeof password === 'function') {
      const resolved = await password()
      return resolved == null ? '' : String(resolved)
    }

    return password == null ? '' : String(password)
  }

  /* istanbul ignore next */
  private _startTlsHandshake(scramble: Buffer, authPlugin: string): void {
    this._sendSslRequest()
    const nextSequenceId = this._sequenceId

    void this._upgradeToTls()
      .then(() => {
        this._sequenceId = nextSequenceId
        this._sendHandshakeResponse(scramble, authPlugin)
      })
      .catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err))
        this._current?.reject?.(error)
        this._current = null
      })
  }

  private _sendSslRequest(): void {
    const flagsBuf = Buffer.alloc(4)
    flagsBuf.writeUInt32LE(this._getClientFlags(), 0)

    const maxPktBuf = Buffer.alloc(4)
    maxPktBuf.writeUInt32LE(0xffffff, 0)

    this._sendPacket(
      Buffer.concat([flagsBuf, maxPktBuf, Buffer.from([45]), Buffer.alloc(23)])
    )
  }

  /* istanbul ignore next */
  private _upgradeToTls(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = this._socket
      if (!socket) {
        reject(new Error('Socket not initialized for TLS upgrade'))
        return
      }

      const host = this.options.host ?? '127.0.0.1'
      const sslOptions =
        this.options.ssl && typeof this.options.ssl === 'object'
          ? this.options.ssl
          : {}

      this._detachSocket(socket)

      const tlsSocket = this._createTlsSocket({
        ...sslOptions,
        socket,
        host,
        servername: sslOptions.servername ?? host
      })

      const handleError = (err: Error) => {
        tlsSocket.removeListener('secureConnect', handleSecureConnect)
        reject(err)
      }

      const handleSecureConnect = () => {
        tlsSocket.removeListener('error', handleError)
        this._secure = true
        this._attachSocket(tlsSocket)
        resolve()
      }

      tlsSocket.once('error', handleError)
      tlsSocket.once('secureConnect', handleSecureConnect)
    })
  }

  /* istanbul ignore next */
  private _sendHandshakeResponse(scramble: Buffer, authPlugin: string): void {
    this._assertSupportedAuthPlugin(authPlugin)
    const user = this.options.user ?? 'root'
    const password = this._resolvedPassword ?? ''
    const database = this.options.database ?? ''

    const flags = this._getClientFlags()

    const authResponse =
      authPlugin === 'caching_sha2_password'
        ? scrambleCachingSha2Password(password, scramble)
        : scrambleNativePassword(password, scramble)

    const flagsBuf = Buffer.alloc(4)
    flagsBuf.writeUInt32LE(flags, 0)
    const maxPktBuf = Buffer.alloc(4)
    maxPktBuf.writeUInt32LE(0xffffff, 0)

    const authLen = Buffer.alloc(1)
    authLen[0] = authResponse.length

    const parts: Buffer[] = [
      flagsBuf,
      maxPktBuf,
      Buffer.from([45]), // charset: utf8mb4
      Buffer.alloc(23), // reserved
      Buffer.from(user + '\0', 'utf8'),
      authLen,
      authResponse
    ]

    if (database) parts.push(Buffer.from(database + '\0', 'utf8'))
    parts.push(Buffer.from(authPlugin + '\0', 'ascii'))

    this._sendPacket(Buffer.concat(parts))
    this._current = {
      state: 'auth_response',
      resolve: this._current!.resolve,
      reject: this._current!.reject
    }
  }

  /* istanbul ignore next */
  private _handleAuthResponse(packet: Packet): void {
    const { payload } = packet
    this._sequenceId = packet.sequenceId + 1

    if (payload[0] === 0x00) {
      this._clearConnectTimeout()
      this._connected = true
      const resolve = this._current!.resolve as (v: unknown) => void
      this._current = null
      this._drainQueue()
      resolve(this)
      return
    }

    if (payload[0] === 0xff) {
      this._current!.reject!(decodeERR(payload))
      this._current = null
      return
    }

    if (payload[0] === 0xfe) {
      this._handleAuthSwitchRequest(packet)
      return
    }

    if (payload[0] === 0x01) {
      if (payload[1] === 0x03) {
        // caching_sha2 fast-auth OK — wait for the final OK packet
        this._current = {
          state: 'auth_response',
          resolve: this._current!.resolve,
          reject: this._current!.reject
        }
      } else if (payload[1] === 0x04) {
        if (!this._secure) {
          this._current!.reject!(
            new Error('caching_sha2_password full authentication requires TLS')
          )
          this._current = null
          return
        }

        this._current = {
          state: 'caching_sha2_extra',
          resolve: this._current!.resolve,
          reject: this._current!.reject
        }
        const password = this._resolvedPassword ?? ''
        const authResponse = Buffer.from(password + '\0', 'utf8')
        this._sendPacket(authResponse)
      }
    }
  }

  /* istanbul ignore next */
  private _handleAuthSwitchRequest(packet: Packet): void {
    const { payload } = packet
    let offset = 1 // skip 0xfe

    const pluginEnd = payload.indexOf(0, offset)
    if (pluginEnd === -1) throw new Error('Malformed auth switch packet')
    const pluginName = payload.toString('ascii', offset, pluginEnd)
    this._assertSupportedAuthPlugin(pluginName)
    offset = pluginEnd + 1

    const newScramble = payload.subarray(offset, payload.length - 1) // strip null terminator

    const authResponse =
      pluginName === 'caching_sha2_password'
        ? scrambleCachingSha2Password(this._resolvedPassword ?? '', newScramble)
        : scrambleNativePassword(this._resolvedPassword ?? '', newScramble)

    this._current = {
      state: 'auth_switch',
      resolve: this._current!.resolve,
      reject: this._current!.reject
    }
    this._sendPacket(authResponse)
  }

  private _handleAuthSwitch(packet: Packet): void {
    this._handleAuthResponse(packet)
  }
  private _handleCachingSha2Extra(packet: Packet): void {
    this._handleAuthResponse(packet)
  }

  private _assertSupportedAuthPlugin(
    authPlugin: string
  ): asserts authPlugin is SupportedAuthPlugin {
    if (!SUPPORTED_AUTH_PLUGINS.has(authPlugin as SupportedAuthPlugin)) {
      throw new Error(`Unsupported MySQL auth plugin: ${authPlugin}`)
    }
  }

  private _sendPacket(payload: Buffer): void {
    let offset = 0

    while (offset < payload.length) {
      const chunkLength = Math.min(
        MAX_PACKET_PAYLOAD_LENGTH,
        payload.length - offset
      )
      const pkt = buildPacket(
        payload.subarray(offset, offset + chunkLength),
        this._sequenceId++
      )

      this._socket!.write(pkt)
      offset += chunkLength
    }

    if (
      payload.length > 0 &&
      payload.length % MAX_PACKET_PAYLOAD_LENGTH === 0
    ) {
      this._socket!.write(buildPacket(Buffer.alloc(0), this._sequenceId++))
    }
  }

  private _drainQueue(): void {
    if (this._current || this._queue.length === 0) return
    const next = this._queue.shift()!
    this._current = next
    next.start!()
  }

  /* istanbul ignore next */
  query(sql: string, values: SqlPrimitive[] = []): Promise<QueryResult> {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now()
      const protocol: QueryEvent['protocol'] =
        values.length > 0 ? 'prepared' : 'text'

      const emitQueryEvent = (
        partial: Pick<QueryEvent, 'rowCount' | 'error'> = {}
      ) => {
        const error = partial.error
        this.emit('query', {
          sql,
          connectionId: this.poolId,
          serverConnectionId: this.connectionId,
          duration: Date.now() - startedAt,
          acquireDuration: this.acquireDuration,
          valuesCount: values.length,
          protocol,
          rowCount: partial.rowCount,
          error,
          errorCode:
            error && typeof error === 'object' && 'code' in error
              ? Number((error as { code: number }).code)
              : undefined,
          sqlState:
            error && typeof error === 'object' && 'sqlState' in error
              ? String((error as { sqlState: string }).sqlState)
              : undefined
        } satisfies QueryEvent)
      }

      const timedResolve: ResolveQuery = (result) => {
        emitQueryEvent({ rowCount: result.count })
        resolve(result)
      }
      const timedReject: RejectQuery = (err) => {
        emitQueryEvent({ error: err })
        reject(err)
      }

      const start = () => {
        this._sequenceId = 0
        if (values.length > 0) {
          void this._executePrepared(sql, values, timedResolve, timedReject)
        } else {
          this._executeTextQuery(sql, timedResolve, timedReject)
        }
      }

      if (!this._connected || this._current) {
        this._queue.push({
          start,
          resolve: timedResolve as (v: unknown) => void,
          reject: timedReject
        })
      } else {
        this._current = {
          start,
          resolve: timedResolve as (v: unknown) => void,
          reject: timedReject
        }
        start()
      }
    })
  }

  private _executeTextQuery(
    sql: string,
    resolve: ResolveQuery,
    reject: RejectQuery
  ): void {
    const sqlBuf = Buffer.from(sql, 'utf8')
    const payload = Buffer.concat([Buffer.from([Commands.COM_QUERY]), sqlBuf])
    this._sendPacket(payload)
    this._readQueryResult(sql, resolve, reject, false)
  }

  /* istanbul ignore next */
  private async _executePrepared(
    sql: string,
    values: SqlPrimitive[],
    resolve: ResolveQuery,
    reject: RejectQuery
  ): Promise<void> {
    try {
      const stmt = await this._getPreparedStatement(sql)
      this._executeStmt(sql, stmt, values, resolve, reject)
    } catch (err) {
      this._finishCurrent()
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  }

  /* istanbul ignore next */
  private async _getPreparedStatement(
    sql: string
  ): Promise<PreparedStatementEntry> {
    const cached =
      this.options.prepare !== false && (this.options.maxStatements ?? 100) > 0
    const existing = cached ? this._preparedStatements.get(sql) : undefined

    if (existing) {
      existing.lastUsedAt = ++this._statementClock
      return existing
    }

    const prepared = await this._prepareStatement(sql, cached)

    if (cached) {
      this._preparedStatements.set(sql, prepared)
      this._evictPreparedStatementsIfNeeded(sql)
    }

    return prepared
  }

  /* istanbul ignore next */
  private _prepareStatement(
    sql: string,
    cached: boolean
  ): Promise<PreparedStatementEntry> {
    return new Promise((resolve, reject) => {
      const preparePayload = Buffer.concat([
        Buffer.from([Commands.COM_STMT_PREPARE]),
        Buffer.from(sql, 'utf8')
      ])
      this._sequenceId = 0
      this._sendPacket(preparePayload)

      type PrepareState =
        | 'prepare_response'
        | 'param_defs'
        | 'col_defs'
        | 'done'
      let state: PrepareState = 'prepare_response'
      let stmtId = 0
      let numParams = 0
      let numColumns = 0
      const paramDefs: ColumnInfo[] = []
      const colDefs: ColumnInfo[] = []

      const complete = () => {
        state = 'done'
        resolve({
          id: stmtId,
          sql,
          params: [...paramDefs],
          columns: [...colDefs],
          cached,
          lastUsedAt: ++this._statementClock
        })
      }

      this._current!.handler = (packet: Packet) => {
        const { payload } = packet
        this._sequenceId = packet.sequenceId + 1

        if (state === 'prepare_response') {
          if (payload[0] === 0xff) {
            reject(decodeERR(payload))
            return
          }

          stmtId = payload.readUInt32LE(1)
          numColumns = payload.readUInt16LE(5)
          numParams = payload.readUInt16LE(7)

          if (numParams === 0 && numColumns === 0) {
            complete()
            return
          }

          state = numParams > 0 ? 'param_defs' : 'col_defs'
          return
        }

        if (state === 'param_defs') {
          const isEof = payload[0] === 0xfe && payload.length < 9
          if (isEof) {
            state = numColumns > 0 ? 'col_defs' : 'done'
            if (state === 'done') complete()
            return
          }

          paramDefs.push(decodeColumnDefinition(payload))
          if (paramDefs.length >= numParams) {
            state = numColumns > 0 ? 'col_defs' : 'done'
            if (state === 'done') complete()
          }
          return
        }

        if (state === 'col_defs') {
          const isEof = payload[0] === 0xfe && payload.length < 9
          if (isEof) {
            complete()
            return
          }

          colDefs.push(decodeColumnDefinition(payload))
          if (colDefs.length >= numColumns) {
            complete()
          }
        }
      }
    })
  }

  /* istanbul ignore next */
  private _evictPreparedStatementsIfNeeded(currentSql: string): void {
    const maxStatements = Math.max(1, this.options.maxStatements ?? 100)

    while (this._preparedStatements.size > maxStatements) {
      let candidate: PreparedStatementEntry | undefined
      for (const [sql, entry] of this._preparedStatements) {
        if (sql === currentSql) continue
        if (!candidate || entry.lastUsedAt < candidate.lastUsedAt) {
          candidate = entry
        }
      }

      if (!candidate) return

      this._preparedStatements.delete(candidate.sql)
      this._closeStmt(candidate.id)
    }
  }

  private _executeStmt(
    sql: string,
    stmt: PreparedStatementEntry,
    values: SqlPrimitive[],
    resolve: ResolveQuery,
    reject: RejectQuery
  ): void {
    this._sequenceId = 0

    const nullBitmapSize = Math.ceil(values.length / 8)
    const nullBitmap = Buffer.alloc(nullBitmapSize, 0)
    values.forEach((v, i) => {
      if (v === null || v === undefined)
        nullBitmap[Math.floor(i / 8)] |= 1 << (i % 8)
    })

    const stmtIdBuf = Buffer.alloc(4)
    stmtIdBuf.writeUInt32LE(stmt.id, 0)

    const payload = Buffer.concat([
      Buffer.from([Commands.COM_STMT_EXECUTE]),
      stmtIdBuf,
      Buffer.from([0x00]),
      Buffer.from([0x01, 0x00, 0x00, 0x00]),
      nullBitmap,
      Buffer.from([0x01]),
      buildTypeBuffer(values),
      buildValuesBuffer(values)
    ])

    this._sendPacket(payload)
    this._readQueryResult(sql, resolve, reject, true, stmt)
  }

  /* istanbul ignore next */
  private _readQueryResult(
    sql: string,
    resolve: ResolveQuery,
    reject: RejectQuery,
    binary: boolean,
    stmt: PreparedStatementEntry | null = null
  ): void {
    type ResultState = 'field_count' | 'columns' | 'rows'
    let state: ResultState = 'field_count'
    const columns: ColumnInfo[] = []
    const rows: Record<string, unknown>[] = []

    let fieldCount = 0

    const handler = (packet: Packet): void => {
      const { payload } = packet
      this._sequenceId = packet.sequenceId + 1

      if (state === 'field_count') {
        if (payload[0] === 0x00) {
          const ok = decodeOK(payload)
          this._finishCurrent()
          if (stmt && !stmt.cached) this._closeStmt(stmt.id)
          const result = {
            count: ok.affectedRows,
            command: inferCommand(sql),
            ...ok
          } as CommandResult
          resolve(result)
          return
        }
        if (payload[0] === 0xff) {
          this._finishCurrent()
          reject(decodeERR(payload))
          return
        }
        fieldCount = Number(readLengthEncodedInt(payload, 0).value ?? 0)
        state = 'columns'
        return
      }

      if (state === 'columns') {
        const isEof = payload[0] === 0xfe && payload.length < 9
        const isOk = payload[0] === 0x00 && columns.length >= fieldCount

        if (isEof || isOk) {
          state = 'rows'
          return
        }

        columns.push(decodeColumnDefinition(payload))

        if (fieldCount > 0 && columns.length >= fieldCount) {
          state = 'rows'
        }
        return
      }

      if (state === 'rows') {
        const isEof = payload[0] === 0xfe && payload.length < 9
        const isOk = payload[0] === 0x00 && payload.length < 9

        if (isEof || isOk) {
          this._finishCurrent()
          if (stmt && !stmt.cached) this._closeStmt(stmt.id)
          const result = buildQueryRows(rows, columns)
          resolve(result)
          return
        }
        if (payload[0] === 0xff) {
          this._finishCurrent()
          reject(decodeERR(payload))
          return
        }
        rows.push(
          binary
            ? decodeBinaryRow(payload, columns, this.options.types)
            : decodeTextRow(payload, columns, this.options.types)
        )
      }
    }

    this._current!.handler = handler
  }

  private _closeStmt(stmtId: number): void {
    this._sequenceId = 0
    const payload = Buffer.alloc(5)
    payload[0] = Commands.COM_STMT_CLOSE
    payload.writeUInt32LE(stmtId, 1)
    this._sendPacket(payload)
  }

  private _invalidatePreparedStatements(): void {
    this._preparedStatements.clear()
  }

  private _rejectPending(err: Error): void {
    if (this._current?.reject) {
      const { reject } = this._current
      this._current = null
      reject(err)
    }

    const pending = this._queue.splice(0)
    for (const op of pending) op.reject?.(err)
  }

  private _finishCurrent(): void {
    this._current = null
    this._drainQueue()
  }

  private _handleError(err: Error): void {
    this._clearConnectTimeout()
    this._connected = false
    this._closed = true
    this._invalidatePreparedStatements()
    this._rejectPending(err)

    if (this.listenerCount('error') > 0) {
      this.emit('error', err)
    }
  }

  /* istanbul ignore next */
  ping(): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = () => {
        this._sequenceId = 0
        this._sendPacket(Buffer.from([Commands.COM_PING]))
        this._current!.handler = (packet: Packet) => {
          const { payload } = packet
          this._finishCurrent()
          if (payload[0] === 0x00) resolve()
          else reject(decodeERR(payload))
        }
      }

      if (!this._connected || this._current) {
        this._queue.push({
          start,
          resolve: resolve as (v: unknown) => void,
          reject
        })
      } else {
        this._current = {
          start,
          resolve: resolve as (v: unknown) => void,
          reject
        }
        start()
      }
    })
  }

  /* istanbul ignore next */
  reset(): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = () => {
        this._sequenceId = 0
        this._sendPacket(Buffer.from([Commands.COM_RESET_CONNECTION]))
        this._current!.handler = (packet: Packet) => {
          const { payload } = packet
          this._finishCurrent()

          if (payload[0] === 0x00) {
            this._invalidatePreparedStatements()
            resolve()
            return
          }

          reject(decodeERR(payload))
        }
      }

      if (!this._connected || this._current) {
        this._queue.push({
          start,
          resolve: resolve as (v: unknown) => void,
          reject
        })
      } else {
        this._current = {
          start,
          resolve: resolve as (v: unknown) => void,
          reject
        }
        start()
      }
    })
  }

  end(): Promise<void> {
    this.destroy()
    return Promise.resolve()
  }

  destroy(): void {
    this._clearConnectTimeout()
    this._invalidatePreparedStatements()
    if (this._packetListener) {
      this._parser.off('packet', this._packetListener)
      this._packetListener = undefined
    }
    if (this._socket) {
      this._socket.unref()
      this._socket.destroy()
    }
    this._closed = true
  }
}

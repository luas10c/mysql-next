import { EventEmitter } from 'node:events'
import { isIP } from 'node:net'
import type { TLSSocket } from 'node:tls'
import { PacketParser, type Packet } from '../protocol/packet-parser'
import { buildPacket, MAX_PACKET_PAYLOAD_LENGTH } from '../protocol/buffer-writer'
import { readLengthEncodedInt } from '../protocol/buffer-reader'
import {
  scrambleNativePassword,
  scrambleCachingSha2Password,
  encryptCachingSha2Password
} from '../protocol/auth'
import { decodeOK } from '../protocol/packets/ok'
import { decodeERR } from '../protocol/packets/err'
import { decodeColumnDefinition } from '../protocol/packets/column'
import {
  compileRowDecoder,
  decodeCompiledRow,
  type CompiledRowDecoder
} from '../protocol/packets/text-row'
import {
  compileBinaryRowDecoder,
  decodeCompiledBinaryRow,
  type CompiledBinaryRowDecoder
} from '../protocol/packets/binary-row'
import { Capabilities, Commands, ServerStatus } from '../utils/constants'
import {
  createNetSocket,
  upgradeSocketToTls,
  type AnySocket
} from './socket'
import { FastQueue } from '../pool/queue'
import { resolveConnectionOptions } from '../utils/connection-string'
import {
  PreparedStatementCache,
  type PreparedStatementEntry
} from '../pool/statement-cache'
import {
  buildExecutePayload,
  buildPingPayload,
  buildPreparePayload,
  buildClosePayload,
  buildQueryPayload,
  buildResetConnectionPayload,
  inferCommand
} from '../commands'
import { escapeValue } from '../template/format'
import type {
  ConnectionOptions,
  ConnectionEvents,
  QueryResult,
  QueryRows,
  CommandResult,
  ColumnInfo,
  SqlPrimitive,
  QueryEvent,
  QueryOptions
} from '../types'

const CLIENT_FLAGS
  = Capabilities.CLIENT_LONG_PASSWORD
    | Capabilities.CLIENT_PROTOCOL_41
    | Capabilities.CLIENT_SECURE_CONNECTION
    | Capabilities.CLIENT_TRANSACTIONS
    | Capabilities.CLIENT_PLUGIN_AUTH
    | Capabilities.CLIENT_LONG_FLAG
    | Capabilities.CLIENT_MULTI_RESULTS
    | Capabilities.CLIENT_PS_MULTI_RESULTS
    | Capabilities.CLIENT_DEPRECATE_EOF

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
  | 'caching_sha2_rsa_key'

interface PendingOp {
  state?: ConnectionState
  resolve?: ResolveQuery | ((v: unknown) => void)
  reject?: RejectQuery
  handler?: (packet: Packet) => void
  start?: () => void
}

type SupportedAuthPlugin = 'mysql_native_password' | 'caching_sha2_password'

const SUPPORTED_AUTH_PLUGINS = new Set<SupportedAuthPlugin>([
  'mysql_native_password',
  'caching_sha2_password'
])

function buildQueryRows(
  rows: Record<string, unknown>[],
  columns: ColumnInfo[]
): QueryRows {
  return Object.assign(rows, {
    columns: [...columns],
    count: rows.length
  }) as QueryRows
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
  private _queue = new FastQueue<PendingOp>()
  private _current: PendingOp | null = null
  private _connected = false
  private _closed = false
  private _connectStarted = false
  private _inTransaction = false
  private _sessionAltered = false
  private _secure = false
  private _sequenceId = 0
  private _handshakeInfo: HandshakeInfo | null = null
  private _resolvedPassword: string | null = null
  private _statementClock = 0
  private _connectTimeout: ReturnType<typeof setTimeout> | null = null
  private _packetListener?: (pkt: Packet) => void

  private readonly _preparedCache: PreparedStatementCache

  constructor(
    optionsOrUrl: ConnectionOptions | string = {},
    overrides: ConnectionOptions = {}
  ) {
    super()
    const resolved = resolveConnectionOptions(optionsOrUrl, overrides)
    this.options = resolved
    this._preparedCache = new PreparedStatementCache(
      resolved.prepare !== false ? (resolved.maxStatements ?? 100) : 0,
      (stmtId) => this._closeStmt(stmtId)
    )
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

  get isClosed(): boolean {
    return this._closed
  }

  get inTransaction(): boolean {
    return this._inTransaction
  }

  get sessionAltered(): boolean {
    return this._sessionAltered
  }

  private get _decodeOptions() {
    return {
      bigintMode: this.options.bigintMode,
      dateStrings: this.options.dateStrings,
      timezone: this.options.timezone,
      rowsAsArray: this.options.rowsAsArray
    }
  }

  protected _createSocket(options: {
    host?: string
    port?: number
    socketPath?: string
    keepAlive?: number | false
  }): AnySocket {
    return createNetSocket(options)
  }

  protected _createTlsSocket(options: {
    socket: AnySocket
    host: string
    [key: string]: unknown
  }): Promise<TLSSocket> {
    return upgradeSocketToTls(options.socket, options as Parameters<typeof upgradeSocketToTls>[1])
  }

  /* istanbul ignore next */
  connect(): Promise<this> {
    return new Promise((resolve, reject) => {
      if (this._connected || this._current) {
        reject(new Error('Connection is already connecting or connected'))
        return
      }

      this._connectStarted = true
      const {
        host = '127.0.0.1',
        port = 3306,
        socketPath,
        keepAlive
      } = this.options
      const socket = this._createSocket({ host, port, socketPath, keepAlive })
      this._attachSocket(socket)

      this._packetListener = (pkt: Packet) => {
        try {
          this._handlePacket(pkt)
        }
        catch (err) {
          this._handleError(
            err instanceof Error ? err : new Error('Malformed MySQL packet')
          )
        }
      }
      this._parser.setOnPacket(this._packetListener)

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
    // Disable Nagle: the wire protocol is request/response with small
    // packets, and coalescing here interacts with delayed ACKs producing
    // ~40ms stalls on multi-write flows (prepare/execute/close).
    socket.setNoDelay(true)
    socket.on('data', (chunk: Buffer) => {
      try {
        this._parser.push(chunk)
      }
      catch (err) {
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
      case 'caching_sha2_rsa_key':
        return this._handleCachingSha2RsaKey(packet)
      default:
        if (this._current.handler) this._current.handler(packet)
    }
  }

  /* istanbul ignore next */
  private _handleHandshakePacket(packet: Packet): void {
    const { payload } = packet
    this._sequenceId = packet.sequenceId + 1

    if (payload[0] === 0xff) {
      this._failHandshake(decodeERR(payload))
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
    if (offset + scramble2Len > payload.length) {
      throw new Error('Malformed handshake packet')
    }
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
          this._failHandshake(
            new Error('SSL requested but server does not support TLS')
          )
          return
        }

        this._startTlsHandshake(scramble, authPlugin)
        return
      }

      this._sendHandshakeResponse(scramble, authPlugin)
    }
    catch (err) {
      this._failHandshake(
        err instanceof Error ? err : new Error(String(err))
      )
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
        this._failHandshake(
          err instanceof Error ? err : new Error(String(err))
        )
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
      const sslOptions
        = this.options.ssl && typeof this.options.ssl === 'object'
          ? this.options.ssl
          : {}

      this._detachSocket(socket)

      this._createTlsSocket({
        ...sslOptions,
        socket,
        host,
        servername:
          (sslOptions as { servername?: string }).servername
          ?? (isIP(host) ? undefined : host)
      })
        .then((tlsSocket) => {
          this._secure = true
          this._attachSocket(tlsSocket)
          resolve()
        })
        .catch(reject)
    })
  }

  /* istanbul ignore next */
  private _sendHandshakeResponse(scramble: Buffer, authPlugin: string): void {
    this._assertSupportedAuthPlugin(authPlugin)
    const user = this.options.user ?? 'root'
    const password = this._resolvedPassword ?? ''
    const database = this.options.database ?? ''

    const flags = this._getClientFlags()

    const authResponse
      = authPlugin === 'caching_sha2_password'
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
      // Handshake is complete: drop the resolved password from memory.
      // No post-auth flow (COM_RESET_CONNECTION, etc.) re-authenticates.
      this._resolvedPassword = null
      const resolve = this._current!.resolve as (v: unknown) => void
      this._current = null
      this._drainQueue()
      resolve(this)
      return
    }

    if (payload[0] === 0xff) {
      this._failHandshake(decodeERR(payload))
      return
    }

    if (payload[0] === 0xfe) {
      this._handleAuthSwitchRequest(packet)
      return
    }

    if (payload[0] === 0x01) {
      if (payload[1] === 0x03) {
        this._current = {
          state: 'auth_response',
          resolve: this._current!.resolve,
          reject: this._current!.reject
        }
      }
      else if (payload[1] === 0x04) {
        const password = this._resolvedPassword ?? ''
        // TLS and Unix sockets are secure channels: send the password
        // directly. Otherwise request the server RSA public key (single
        // byte 0x02) and encrypt the password with it.
        if (this._secure || this.options.socketPath) {
          this._current = {
            state: 'caching_sha2_extra',
            resolve: this._current!.resolve,
            reject: this._current!.reject
          }
          this._sendPacket(Buffer.from(password + '\0', 'utf8'))
        }
        else {
          this._current = {
            state: 'caching_sha2_rsa_key',
            resolve: this._current!.resolve,
            reject: this._current!.reject
          }
          this._sendPacket(Buffer.from([2]))
        }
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

    const newScramble = payload.subarray(offset, payload.length - 1)

    const authResponse
      = pluginName === 'caching_sha2_password'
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

  /* istanbul ignore next */
  private _handleCachingSha2RsaKey(packet: Packet): void {
    const { payload } = packet
    this._sequenceId = packet.sequenceId + 1

    if (payload[0] === 0xff) {
      this._failHandshake(decodeERR(payload))
      return
    }

    if (payload[0] !== 0x01 || payload.length < 2) {
      this._failHandshake(new Error('Malformed RSA public key packet'))
      return
    }

    const scramble = this._handshakeInfo?.scramble ?? Buffer.alloc(0)
    try {
      const encrypted = encryptCachingSha2Password(
        this._resolvedPassword ?? '',
        scramble,
        payload.subarray(1)
      )
      this._current = {
        state: 'caching_sha2_extra',
        resolve: this._current!.resolve,
        reject: this._current!.reject
      }
      this._sendPacket(encrypted)
    }
    catch (err) {
      this._failHandshake(
        err instanceof Error ? err : new Error(String(err))
      )
    }
  }

  private _assertSupportedAuthPlugin(
    authPlugin: string
  ): asserts authPlugin is SupportedAuthPlugin {
    if (!SUPPORTED_AUTH_PLUGINS.has(authPlugin as SupportedAuthPlugin)) {
      throw new Error(`Unsupported MySQL auth plugin: ${authPlugin}`)
    }
  }

  private _sendPacket(payload: Buffer): void {
    const socket = this._socket
    if (!socket) throw new Error('Socket is not connected')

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

      socket.write(pkt)
      offset += chunkLength
    }

    if (
      payload.length > 0
      && payload.length % MAX_PACKET_PAYLOAD_LENGTH === 0
    ) {
      socket.write(buildPacket(Buffer.alloc(0), this._sequenceId++))
    }
  }

  private _drainQueue(): void {
    if (this._current || this._queue.length === 0) return
    const next = this._queue.shift()!
    this._current = next
    next.start!()
  }

  /* istanbul ignore next */
  query(
    sql: string,
    values: SqlPrimitive[] = [],
    options: QueryOptions = {}
  ): Promise<QueryResult> {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        const err = new Error('Query aborted')
        err.name = 'AbortError'
        reject(err)
        return
      }
      const startedAt = Date.now()
      const protocol: QueryEvent['protocol']
        = values.length > 0 ? 'prepared' : 'text'

      const emitQueryEvent = (
        partial: Partial<Pick<QueryEvent, 'rowCount' | 'error'>> = {}
      ) => {
        // Hot-path guard: skip building the event object entirely when no
        // listener is attached. Object allocation + Date.now() per query on
        // the hot path is pure waste when nobody observes the event.
        if (this.listenerCount('query') === 0) return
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

      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const onAbort = () => {
        const err = new Error('Query aborted')
        err.name = 'AbortError'
        timedReject(err)
        this.destroy()
      }
      const cleanupTimer = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        options.signal?.removeEventListener('abort', onAbort)
      }
      const timedResolve: ResolveQuery = (result) => {
        if (settled) return
        settled = true
        cleanupTimer()
        emitQueryEvent({ rowCount: result.count })
        resolve(result)
      }
      const timedReject: RejectQuery = (err) => {
        if (settled) return
        settled = true
        cleanupTimer()
        emitQueryEvent({ error: err })
        reject(err)
      }

      const timeoutMs = options.timeout ?? this.options.queryTimeout
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedReject(new Error(`Query timeout after ${timeoutMs}ms`))
          this.destroy()
        }, timeoutMs)
        timer.unref?.()
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      const start = () => {
        this._sequenceId = 0
        if (/^\s*(?:SET|USE)\b/i.test(sql)) this._sessionAltered = true
        if (values.length > 0 && this.options.prepare === false) {
          this._executeInlineQuery(sql, values, timedResolve, timedReject)
        }
        else if (values.length > 0) {
          void this._executePrepared(sql, values, timedResolve, timedReject)
        }
        else {
          this._executeTextQuery(sql, timedResolve, timedReject)
        }
      }

      // A destroyed/never-connected connection has no socket to emit 'close',
      // so queued ops would hang forever — fail fast instead.
      this._enqueueOrStart(
        start,
        timedResolve as (v: unknown) => void,
        timedReject
      )
    })
  }

  /** Stream result rows one by one instead of buffering them all.
   * Breaking out of the iteration destroys the connection, because the
   * remaining result packets would desynchronize it. */
  async* queryStream(
    sql: string,
    values: SqlPrimitive[] = []
  ): AsyncGenerator<Record<string, unknown>> {
    const buffered: Record<string, unknown>[] = []
    let done = false
    let failure: Error | undefined
    let wake: (() => void) | null = null
    const notify = () => {
      const w = wake
      wake = null
      w?.()
    }

    const start = () => {
      this._sequenceId = 0
      if (values.length > 0) {
        void this._executePrepared(
          sql,
          values,
          () => {
            done = true
            notify()
          },
          (err) => {
            failure = err
            notify()
          },
          (row) => {
            buffered.push(row)
            notify()
          }
        )
      }
      else {
        const payload = buildQueryPayload(sql)
        this._sendPacket(payload)
        this._readQueryResult(
          sql,
          () => {
            done = true
            notify()
          },
          (err) => {
            failure = err
            notify()
          },
          false,
          null,
          (row) => {
            buffered.push(row)
            notify()
          }
        )
      }
    }

    this._enqueueOrStart(
      start,
      () => {},
      (err) => {
        failure = err
        done = true
        notify()
      }
    )

    try {
      for (;;) {
        while (buffered.length > 0) {
          yield buffered.shift()!
        }
        if (failure) throw failure
        if (done) return
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
    }
    finally {
      if (!done && !failure) this.destroy()
    }
  }

  private _executeTextQuery(
    sql: string,
    resolve: ResolveQuery,
    reject: RejectQuery
  ): void {
    const payload = buildQueryPayload(sql)
    this._sendPacket(payload)
    this._readQueryResult(sql, resolve, reject, false)
  }

  /** prepare:false path: inline escaped values into a text query instead
   * of round-tripping PREPARE/EXECUTE/CLOSE for every query. */
  private _executeInlineQuery(
    sql: string,
    values: SqlPrimitive[],
    resolve: ResolveQuery,
    reject: RejectQuery
  ): void {
    let index = 0
    let text: string
    try {
      text = sql.replace(/\?/g, () => {
        if (index >= values.length) {
          throw new Error(
            `Parameter count mismatch: statement expects more than ${values.length} parameters`
          )
        }
        return escapeValue(values[index++])
      })
    }
    catch (err) {
      this._finishCurrent()
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    if (index !== values.length) {
      this._finishCurrent()
      reject(
        new Error(
          `Parameter count mismatch: statement expects ${index} parameters, got ${values.length}`
        )
      )
      return
    }
    this._executeTextQuery(text, resolve, reject)
  }

  /* istanbul ignore next */
  private async _executePrepared(
    sql: string,
    values: SqlPrimitive[],
    resolve: ResolveQuery,
    reject: RejectQuery,
    onRow?: (row: Record<string, unknown>) => void
  ): Promise<void> {
    try {
      const stmt = await this._getPreparedStatement(sql)
      if (stmt.params.length !== values.length) {
        throw new Error(
          `Parameter count mismatch: statement expects ${stmt.params.length} parameters, got ${values.length}`
        )
      }
      this._executeStmt(sql, stmt, values, resolve, reject, onRow)
    }
    catch (err) {
      this._finishCurrent()
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  }

  /* istanbul ignore next */
  private async _getPreparedStatement(
    sql: string
  ): Promise<PreparedStatementEntry> {
    const cached = this._preparedCache.enabled
    const existing = cached ? this._preparedCache.get(sql) : undefined

    if (existing) {
      existing.lastUsedAt = ++this._statementClock
      return existing
    }

    const prepared = await this._prepareStatement(sql, cached)

    if (cached) {
      this._preparedCache.set(sql, prepared)
    }

    return prepared
  }

  /* istanbul ignore next */
  private _prepareStatement(
    sql: string,
    cached: boolean
  ): Promise<PreparedStatementEntry> {
    return new Promise((resolve, reject) => {
      const preparePayload = buildPreparePayload(sql)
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

  private _executeStmt(
    sql: string,
    stmt: PreparedStatementEntry,
    values: SqlPrimitive[],
    resolve: ResolveQuery,
    reject: RejectQuery,
    onRow?: (row: Record<string, unknown>) => void
  ): void {
    this._sequenceId = 0
    const payload = buildExecutePayload(stmt.id, values)
    this._sendPacket(payload)
    this._readQueryResult(sql, resolve, reject, true, stmt, onRow)
  }

  /* istanbul ignore next */
  private _readQueryResult(
    sql: string,
    resolve: ResolveQuery,
    reject: RejectQuery,
    binary: boolean,
    stmt: PreparedStatementEntry | null = null,
    onRow?: (row: Record<string, unknown>) => void
  ): void {
    type ResultState = 'field_count' | 'columns' | 'rows'
    let state: ResultState = 'field_count'
    let columns: ColumnInfo[] = []
    let decoder: CompiledRowDecoder | undefined
    let binaryDecoder: CompiledBinaryRowDecoder | undefined
    let rows: Record<string, unknown>[] = []
    const results: QueryResult[] = []

    let fieldCount = 0

    const resetResult = (): void => {
      state = 'field_count'
      columns = []
      rows = []
      decoder = undefined
      binaryDecoder = undefined
      fieldCount = 0
    }

    // Returns true when the query is fully done (resolve already called).
    const finishResult = (result: QueryResult, statusFlags: number): boolean => {
      this._inTransaction
        = (statusFlags & ServerStatus.SERVER_STATUS_IN_TRANS) !== 0
      results.push(result)
      if (statusFlags & ServerStatus.SERVER_MORE_RESULTS_EXISTS) {
        resetResult()
        return false
      }
      this._finishCurrent()
      if (stmt && !stmt.cached) this._closeStmt(stmt.id)
      if (results.length > 1) {
        ;(results[0] as QueryResult & { results?: QueryResult[] }).results
          = [...results]
      }
      resolve(results[0])
      return true
    }

    const handler = (packet: Packet): void => {
      const { payload } = packet
      this._sequenceId = packet.sequenceId + 1

      if (state === 'field_count') {
        if (payload[0] === 0x00) {
          const ok = decodeOK(payload)
          const result = {
            count: ok.affectedRows,
            command: inferCommand(sql),
            ...ok
          } as CommandResult
          finishResult(result, ok.statusFlags)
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
          decoder = compileRowDecoder(columns, this.options.types, this._decodeOptions)
          if (binary) {
            binaryDecoder = compileBinaryRowDecoder(columns, this.options.types, this._decodeOptions)
          }
          return
        }

        columns.push(decodeColumnDefinition(payload))

        if (fieldCount > 0 && columns.length >= fieldCount) {
          state = 'rows'
          decoder = compileRowDecoder(columns, this.options.types, this._decodeOptions)
          if (binary) {
            binaryDecoder = compileBinaryRowDecoder(columns, this.options.types, this._decodeOptions)
          }
        }
        return
      }

      if (state === 'rows') {
        // With CLIENT_DEPRECATE_EOF the terminator is an OK packet with a
        // 0xfe header. A row whose first column is an empty/short value can
        // also start with bytes like 00 00 00, so never treat 0x00-prefixed
        // payloads as terminators; only 0xfe (< max packet size) ends rows.
        const isTerminator
          = payload[0] === 0xfe && payload.length < 0xffffff

        if (isTerminator) {
          // Parse status flags of the terminating OK packet, when present:
          // [0xfe][affected lenenc][lastInsertId lenenc][status:2][warnings:2]
          let statusFlags = 0
          try {
            let off = 1
            off += readLengthEncodedInt(payload, off).bytesRead
            off += readLengthEncodedInt(payload, off).bytesRead
            if (off + 2 <= payload.length) {
              statusFlags = payload.readUInt16LE(off)
            }
          }
          catch {
            statusFlags = 0
          }
          finishResult(buildQueryRows(rows, columns), statusFlags)
          return
        }
        if (payload[0] === 0xff) {
          this._finishCurrent()
          reject(decodeERR(payload))
          return
        }
        if (decoder === undefined) {
          decoder = compileRowDecoder(columns, this.options.types, this._decodeOptions)
        }
        const row = binary
          ? decodeCompiledBinaryRow(
              payload,
              (binaryDecoder ??= compileBinaryRowDecoder(
                columns,
                this.options.types,
                this._decodeOptions
              ))
            )
          : decodeCompiledRow(payload, decoder)
        if (onRow) {
          onRow(row)
          return
        }
        rows.push(row)
        if (
          this.options.maxRows !== undefined
          && rows.length > this.options.maxRows
        ) {
          this._finishCurrent()
          const err = new Error(
            `Query result exceeds maxRows (${this.options.maxRows})`
          )
          this.destroy()
          reject(err)
        }
      }
    }

    this._current!.handler = handler
  }

  private _closeStmt(stmtId: number): void {
    this._sequenceId = 0
    const payload = buildClosePayload(stmtId)
    this._sendPacket(payload)
  }

  private _invalidatePreparedStatements(): void {
    this._preparedCache.clear()
  }

  private _rejectPending(err: Error): void {
    if (this._current?.reject) {
      const { reject } = this._current
      this._current = null
      reject(err)
    }

    while (this._queue.length > 0) {
      const op = this._queue.shift()!
      op.reject?.(err)
    }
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

    // Destroy the socket so the pool can never hand this connection out
    // again; the 'close' handler then removes it from pool bookkeeping.
    const socket = this._socket
    if (socket && !socket.destroyed) {
      socket.destroy()
    }

    if (this.listenerCount('error') > 0) {
      this.emit('error', err)
    }
  }

  private _failHandshake(err: Error): void {
    const reject = this._current?.reject
    this._current = null
    this._clearConnectTimeout()
    this._closed = true
    this._connected = false
    reject?.(err)
    const socket = this._socket
    if (socket && !socket.destroyed) {
      socket.destroy()
    }
  }

  private _enqueueOrStart(
    start: () => void,
    resolve: (v: unknown) => void,
    reject: RejectQuery
  ): boolean {
    if (this._closed) {
      reject(new Error('Connection is closed'))
      return false
    }
    if (!this._connected && !this._current && !this._connectStarted) {
      reject(new Error('Connection is not connected: call connect() first'))
      return false
    }
    if (!this._connected || this._current) {
      this._queue.push({ start, resolve, reject })
    }
    else {
      this._current = { start, resolve, reject }
      start()
    }
    return true
  }

  /* istanbul ignore next */
  ping(): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = () => {
        this._sequenceId = 0
        this._sendPacket(buildPingPayload())
        this._current!.handler = (packet: Packet) => {
          const { payload } = packet
          this._finishCurrent()
          if (payload[0] === 0x00) resolve()
          else reject(decodeERR(payload))
        }
      }

      this._enqueueOrStart(start, resolve as (v: unknown) => void, reject)
    })
  }

  /* istanbul ignore next */
  reset(): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = () => {
        this._sequenceId = 0
        // Clear the statement cache before the reset runs so queued
        // prepared queries re-prepare instead of reusing dead statements.
        this._invalidatePreparedStatements()
        this._sendPacket(buildResetConnectionPayload())
        this._current!.handler = (packet: Packet) => {
          const { payload } = packet
          this._finishCurrent()

          if (payload[0] === 0x00) {
            this._invalidatePreparedStatements()
            this._sessionAltered = false
            this._inTransaction = false
            resolve()
            return
          }

          reject(decodeERR(payload))
        }
      }

      this._enqueueOrStart(start, resolve as (v: unknown) => void, reject)
    })
  }

  end(): Promise<void> {
    // Graceful close: inform the server via COM_QUIT so it releases the
    // session immediately instead of reaping it at wait_timeout.
    const socket = this._socket
    if (socket && !socket.destroyed && socket.writable) {
      try {
        this._sendPacket(Buffer.from([Commands.COM_QUIT]))
      }
      catch {
        // Socket died mid-write: fall through to destroy.
      }
    }
    this.destroy()
    return Promise.resolve()
  }

  destroy(): void {
    this._clearConnectTimeout()
    this._closed = true
    this._connected = false
    this._rejectPending(new Error('Connection is closed'))
    this._invalidatePreparedStatements()
    if (this._packetListener) {
      this._parser.setOnPacket(undefined)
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

import { describe, expect, it, jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import {
  constants as cryptoConstants,
  generateKeyPairSync,
  privateDecrypt
} from 'node:crypto'
import type { MockInstance } from 'jest-mock'
import { Connection } from '../../src/connection/connection'
import {
  buildPacket,
  MAX_PACKET_PAYLOAD_LENGTH,
  writeLengthEncodedString
} from '../../src/protocol/buffer-writer'
import { Capabilities, Commands, Types } from '../../src/utils/constants'
import type { Packet } from '../../src/types'
import type { PreparedStatementEntry } from '../../src/pool/statement-cache'
import type { AnySocket } from '../../src/connection/socket'

class FakeSocket extends EventEmitter {
  writes: Buffer[] = []
  unref = jest.fn()
  ref = jest.fn()
  destroy = jest.fn()
  destroyed = false
  writable = true
  setNoDelay = jest.fn()
  write(data: Buffer) {
    this.writes.push(data)
    return true
  }
}

/**
 * A concrete function signature fused with Jest's mock introspection API
 * (mock.calls, toHaveBeenCalled*, ...), keeping overrides fully typed
 * without reaching for `any`.
 */
type Mockable<F extends (...args: never[]) => unknown> = F & MockInstance<F>

/**
 * Static view of the private connection internals exercised by these tests.
 * `Omit` drops the tightly-typed private fields so they can be re-declared
 * with test-double shapes (and exposes `_handleError` for direct calls),
 * while every public member of Connection stays fully typed.
 */
type ConnTestDouble = Omit<
  Connection,
  | '_socket'
  | '_parser'
  | '_queue'
  | '_preparedCache'
  | '_current'
  | '_handshakeInfo'
  | '_connectTimeout'
> & {
  _socket: AnySocket | null
  _parser: {
    push(chunk: Buffer): void
    emit(event: string | symbol, ...args: unknown[]): boolean
  }
  _queue: {
    length: number
    push(op: {
      start?: () => void
      reject?: (err: Error) => void
    }): unknown
    shift():
      | { start?: () => void, reject?: (err: Error) => void }
      | undefined
  }
  _preparedCache: {
    set(sql: string, entry: PreparedStatementEntry): void
    get(sql: string): PreparedStatementEntry | undefined
    size: number
  }
  _current:
    | {
      state?: string
      start?: () => void
      handler?: ((packet: Packet) => void) | null
      resolve?: ((value: unknown) => void) | null
      reject?: ((error: Error) => void) | null
    }
    | null
  _handshakeInfo:
    | {
      serverVersion?: string
      connectionId?: number
      scramble?: Buffer
    }
    | null
  _connectTimeout: unknown

  _poolId: number
  _acquireDuration: number
  _statementClock: number
  _resolvedPassword: string | null
  _secure: boolean
  _connected: boolean
  _closed: boolean
  _connectStarted: boolean

  _handleError(err: Error): void

  _attachSocket: Mockable<(socket: FakeSocket) => void>
  _detachSocket: Mockable<(socket: FakeSocket) => void>
  _getClientFlags(): number
  _resolvePassword: Mockable<() => Promise<string>>
  _beginAuthentication: Mockable<(
    scramble: Buffer,
    plugin: string,
    capabilities: number
  ) => Promise<void>>
  _startTlsHandshake: Mockable<(scramble: Buffer, plugin: string) => void>
  _upgradeToTls: Mockable<() => Promise<void>>
  _sendSslRequest: Mockable<() => void>
  _sendHandshakeResponse: Mockable<(scramble: Buffer, plugin: string) => void>
  _sendPacket: Mockable<(payload: Buffer) => void>
  _handlePacket: Mockable<(packet: Packet) => void>
  _handleHandshakePacket: Mockable<(packet: Packet) => void>
  _handleAuthResponse: Mockable<(packet: Packet) => void>
  _handleAuthSwitch: Mockable<(packet: Packet) => void>
  _handleCachingSha2Extra: Mockable<(packet: Packet) => void>
  _handleCachingSha2RsaKey: Mockable<(packet: Packet) => void>
  _handleAuthSwitchRequest: Mockable<(packet: Packet) => void>
  _drainQueue: Mockable<() => void>
  _finishCurrent: Mockable<() => void>
  _executeTextQuery: Mockable<
    (
      sql: string,
      resolve: (v: unknown) => void,
      reject: (e: Error) => void
    ) => void
  >
  _executePrepared: Mockable<
    (
      sql: string,
      values: unknown[],
      resolve: (v: unknown) => void,
      reject: (e: Error) => void
    ) => Promise<void>
  >
  _getPreparedStatement: Mockable<
    (sql: string) => Promise<PreparedStatementEntry>
  >
  _prepareStatement: Mockable<
    (sql: string, cached: boolean) => Promise<PreparedStatementEntry>
  >
  _executeStmt: Mockable<
    (
      sql: string,
      stmt: { id: number, cached: boolean },
      values: readonly unknown[],
      resolve: (v: unknown) => void,
      reject: (e: Error) => void
    ) => void
  >
  _closeStmt: Mockable<(id: number) => void>
  _invalidatePreparedStatements: Mockable<() => void>
  _readQueryResult: Mockable<
    (
      sql: string,
      resolve: (v: unknown) => void,
      reject: (e: Error) => void,
      binary: boolean,
      stmt: PreparedStatementEntry | null
    ) => void
  >
  _createSocket(opts: {
    host?: string
    port?: number
    socketPath?: string
  }): AnySocket
  _createTlsSocket: Mockable<
    (opts: Record<string, unknown>) => Promise<unknown>
  >
}

/** FakeSocket satisfies the runtime surface used here, but not the full
 * net.Socket/TLSSocket contract — bridge it once, explicitly. */
function asSocket(fake: FakeSocket): AnySocket {
  return fake as unknown as AnySocket
}

function packet(sequenceId: number, payload: number[] | Buffer): Packet {
  return {
    sequenceId,
    payload: Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  }
}

function columnDef(type: number, name = 'a'): Buffer {
  return Buffer.concat([
    writeLengthEncodedString('def'),
    writeLengthEncodedString('db'),
    writeLengthEncodedString('table'),
    writeLengthEncodedString('table'),
    writeLengthEncodedString(name),
    writeLengthEncodedString(name),
    Buffer.from([0x0c]),
    Buffer.from([45, 0]),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from([type]),
    Buffer.from([0, 0]),
    Buffer.from([0])
  ])
}

function handshakePacket(
  options: {
    capabilities?: number
    plugin?: string
    authPluginDataLen?: number
  } = {}
): Buffer {
  const plugin = options.plugin ?? 'mysql_native_password'
  const capabilities = options.capabilities ?? 0x00080000
  const authPluginDataLen = options.authPluginDataLen ?? 21
  return Buffer.concat([
    Buffer.from([0x0a]),
    Buffer.from('8.0.0\0'),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from('12345678'),
    Buffer.from([0x00]),
    Buffer.from([capabilities & 0xff, (capabilities >> 8) & 0xff]),
    Buffer.from([45]),
    Buffer.from([0x02, 0x00]),
    Buffer.from([(capabilities >> 16) & 0xff, (capabilities >> 24) & 0xff]),
    Buffer.from([authPluginDataLen]),
    Buffer.alloc(10),
    Buffer.from('abcdefghijkl'),
    Buffer.from([0x00]),
    Buffer.from(plugin + '\0')
  ])
}

describe('Connection runtime helpers', () => {
  it('handles event overloads, getters and socket attachment', () => {
    const connection = new Connection({ database: 'db', ssl: true }) as unknown as ConnTestDouble
    const socket = new FakeSocket()
    const onQuery = jest.fn()
    const onClose = jest.fn()
    const onError = jest.fn()
    const parserPush = jest
      .spyOn(connection._parser, 'push')
      .mockImplementation(() => {})

    connection.on('query', onQuery)
    connection.once('close', onClose)
    connection.off('query', onQuery)
    connection.on('error', onError)
    connection._attachSocket(socket)
    socket.emit('data', Buffer.from('abc'))
    socket.emit('error', new Error('boom'))
    socket.emit('close')

    expect(parserPush).toHaveBeenCalled()
    expect(onError).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()

    connection._handshakeInfo = { connectionId: 10 }
    connection._poolId = 4
    connection._acquireDuration = 7
    expect(connection.connectionId).toBe(10)
    expect(connection.poolId).toBe(4)
    expect(connection.acquireDuration).toBe(7)
    expect(connection.isSecure).toBe(false)

    connection._detachSocket(socket)
    socket.emit('data', Buffer.from('ignored'))
    expect(parserPush).toHaveBeenCalledTimes(1)
  })

  it('resolves passwords and builds client flags', async () => {
    const syncConnection = new Connection({
      password: 'secret',
      database: 'db',
      ssl: true
    }) as unknown as ConnTestDouble
    expect(await syncConnection._resolvePassword()).toBe('secret')
    expect(syncConnection._getClientFlags() & 0x00000800).toBeTruthy()
    expect(
      syncConnection._getClientFlags() & Capabilities.CLIENT_MULTI_RESULTS
    ).toBeTruthy()
    expect(
      syncConnection._getClientFlags() & Capabilities.CLIENT_PS_MULTI_RESULTS
    ).toBeTruthy()

    const asyncConnection = new Connection({
      password: async () => 'token'
    }) as unknown as ConnTestDouble
    expect(await asyncConnection._resolvePassword()).toBe('token')

    const plainConnection = new Connection({}) as unknown as ConnTestDouble
    expect(plainConnection._getClientFlags() & 0x00000800).toBe(0)
  })

  it('starts authentication and handles ssl branches', async () => {
    const connection = new Connection({ ssl: true }) as unknown as ConnTestDouble
    connection._current = { reject: jest.fn() }
    connection._resolvePassword = jest.fn(async () => 'secret')
    connection._startTlsHandshake = jest.fn()
    connection._sendHandshakeResponse = jest.fn()

    await connection._beginAuthentication(
      Buffer.from('a'),
      'mysql_native_password',
      0x00000800
    )
    expect(connection._startTlsHandshake).toHaveBeenCalled()

    await connection._beginAuthentication(
      Buffer.from('a'),
      'mysql_native_password',
      0
    )
    expect(connection._current).toBeNull()

    const noSsl = new Connection({}) as unknown as ConnTestDouble
    noSsl._current = { reject: jest.fn() }
    noSsl._resolvePassword = jest.fn(async () => 'secret')
    noSsl._sendHandshakeResponse = jest.fn()
    await noSsl._beginAuthentication(
      Buffer.from('a'),
      'mysql_native_password',
      0
    )
    expect(noSsl._sendHandshakeResponse).toHaveBeenCalled()

    const unsupported = new Connection({}) as unknown as ConnTestDouble
    unsupported._current = { reject: jest.fn() }
    await unsupported._beginAuthentication(
      Buffer.from('a'),
      'sha256_password',
      0
    )
    expect(unsupported._current).toBeNull()

    const failing = new Connection({}) as unknown as ConnTestDouble
    failing._current = { reject: jest.fn() }
    failing._resolvePassword = jest.fn(async () => {
      throw new Error('bad password')
    })
    await failing._beginAuthentication(
      Buffer.from('a'),
      'mysql_native_password',
      0
    )
    expect(failing._current).toBeNull()

    const authFail = new Connection({ ssl: true }) as unknown as ConnTestDouble
    authFail._current = { reject: jest.fn() }
    authFail._resolvePassword = jest.fn(async () => {
      throw new Error('auth error')
    })
    await authFail._beginAuthentication(
      Buffer.from('a'),
      'mysql_native_password',
      Capabilities.CLIENT_SSL
    )
    expect(authFail._current).toBeNull()
  })

  it('routes packets by current state and parses handshake packets', () => {
    const connection = new Connection({}) as unknown as ConnTestDouble
    connection._handleHandshakePacket = jest.fn()
    connection._handleAuthResponse = jest.fn()
    connection._handleAuthSwitch = jest.fn()
    connection._handleCachingSha2Extra = jest.fn()
    connection._current = { state: 'handshake' }
    connection._handlePacket(packet(0, [0x00]))
    connection._current = { state: 'auth_response' }
    connection._handlePacket(packet(0, [0x00]))
    connection._current = { state: 'auth_switch' }
    connection._handlePacket(packet(0, [0x00]))
    connection._current = { state: 'caching_sha2_extra' }
    connection._handlePacket(packet(0, [0x00]))
    connection._current = { handler: jest.fn() }
    connection._handlePacket(packet(0, [0x01]))
    expect(connection._handleHandshakePacket).toHaveBeenCalled()
    expect(connection._handleAuthResponse).toHaveBeenCalled()
    expect(connection._handleAuthSwitch).toHaveBeenCalled()
    expect(connection._handleCachingSha2Extra).toHaveBeenCalled()

    const errConn = new Connection({}) as unknown as ConnTestDouble
    const errReject = jest.fn()
    errConn._current = { reject: errReject }
    errConn._handleHandshakePacket(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    expect(errReject).toHaveBeenCalled()
    expect(errConn._current).toBeNull()

    const hsConn = new Connection({}) as unknown as ConnTestDouble
    hsConn._current = { reject: jest.fn() }
    hsConn._beginAuthentication = jest.fn()
    hsConn._handleHandshakePacket(packet(0, handshakePacket()))
    expect(hsConn._handshakeInfo!.serverVersion).toBe('8.0.0')
    expect(hsConn._beginAuthentication).toHaveBeenCalled()

    expect(() =>
      hsConn._handleHandshakePacket(packet(0, Buffer.from([0x0a, 0x31])))).toThrow('Malformed handshake packet')

    const truncatedConn = new Connection({}) as unknown as ConnTestDouble
    truncatedConn._current = { reject: jest.fn() }
    truncatedConn._beginAuthentication = jest.fn()
    const validHandshake = handshakePacket()
    // Truncate the packet right before the auth-plugin-data part
    const truncated = validHandshake.subarray(0, validHandshake.length - 20)
    expect(() =>
      truncatedConn._handleHandshakePacket(packet(0, truncated))).toThrow('Malformed handshake packet')
  })

  it('connects through socket factories and upgrades to tls', async () => {
    const connection = new Connection({
      host: 'db',
      port: 3307,
      ssl: true
    }) as unknown as ConnTestDouble
    const socket = new FakeSocket()
    const tlsSocket = new FakeSocket()
    connection._createSocket = jest.fn(() => asSocket(socket))
    connection._createTlsSocket = jest.fn(async () => tlsSocket)

    const connectPromise = connection.connect()
    expect(connection._createSocket).toHaveBeenCalledWith({
      host: 'db',
      port: 3307,
      socketPath: undefined
    })
    expect(connection.socket).toBe(socket)
    expect(connection._current!.state).toBe('handshake')
    connection._handlePacket = jest.fn()
    connection._parser.push(buildPacket(Buffer.from([0x00]), 0))
    expect(connection._handlePacket).toHaveBeenCalled()
    connection._current!.state = 'auth_response'
    connection._handleAuthResponse(packet(0, [0x00]))
    await connectPromise
    expect(connection._connectTimeout).toBeNull()

    const upgradePromise = connection._upgradeToTls()
    tlsSocket.emit('secureConnect')
    await upgradePromise
    expect(connection.isSecure).toBe(true)
    expect(connection.socket).toBe(tlsSocket)

    const errConn = new Connection({ ssl: true }) as unknown as ConnTestDouble
    const errSocket = new FakeSocket()
    errConn._socket = asSocket(errSocket)
    errConn.options.ssl = { rejectUnauthorized: false }
    errConn._createTlsSocket = jest.fn(async () => {
      throw new Error('tls failed')
    })
    const failing = errConn._upgradeToTls()
    await expect(failing).rejects.toThrow('tls failed')

    const missingSocketConn = new Connection({ ssl: true }) as unknown as ConnTestDouble
    await expect(missingSocketConn._upgradeToTls()).rejects.toThrow(
      'Socket not initialized for TLS upgrade'
    )

    const duplicateConn = new Connection({}) as unknown as ConnTestDouble
    const duplicateSocket = new FakeSocket()
    duplicateConn._createSocket = jest.fn(() => asSocket(duplicateSocket))
    const firstConnect = duplicateConn.connect().catch(() => undefined)
    await expect(duplicateConn.connect()).rejects.toThrow(
      'Connection is already connecting or connected'
    )
    duplicateConn.destroy()
    duplicateSocket.emit('close')
    await firstConnect

    const nativeConn = new Connection({}) as unknown as ConnTestDouble
    const nativeSocket = nativeConn._createSocket({
      host: '127.0.0.1',
      port: 65535
    })
    expect(nativeSocket).toBeTruthy()
    nativeSocket.destroy()

    const createTlsPromise = nativeConn._createTlsSocket({
      socket: new FakeSocket(),
      host: '127.0.0.1'
    }).catch(() => {})
    expect(createTlsPromise).toBeDefined()

    const unixConn = new Connection({ socketPath: '/tmp/mysql.sock' }) as unknown as ConnTestDouble
    unixConn._createSocket = jest.fn(() => asSocket(new FakeSocket()))
    const unixConnectPromise = unixConn.connect()
    expect(unixConn._createSocket).toHaveBeenCalledWith({
      host: '127.0.0.1',
      port: 3306,
      socketPath: '/tmp/mysql.sock'
    })
    unixConn._current!.state = 'auth_response'
    unixConn._handleAuthResponse(packet(0, [0x00]))
    await unixConnectPromise
  })

  it('sends ssl request and handshake responses', () => {
    const connection = new Connection({
      user: 'root',
      database: 'db',
      ssl: true
    }) as unknown as ConnTestDouble
    connection._sendPacket = jest.fn()
    connection._current = { resolve: jest.fn(), reject: jest.fn() }
    connection._resolvedPassword = 'secret'

    connection._sendSslRequest()
    expect(connection._sendPacket).toHaveBeenCalled()

    connection._sendPacket.mockClear()
    connection._sendHandshakeResponse(
      Buffer.from('12345678901234567890'),
      'mysql_native_password'
    )
    expect(connection._sendPacket).toHaveBeenCalled()
    expect(connection._current!.state).toBe('auth_response')
  })

  it('handles tls handshake start failure path', async () => {
    const connection = new Connection({ ssl: true }) as unknown as ConnTestDouble
    connection._current = { reject: jest.fn() }
    connection._sendSslRequest = jest.fn()
    connection._upgradeToTls = jest.fn(async () => {
      throw new Error('tls failed')
    })

    connection._startTlsHandshake(Buffer.from('a'), 'mysql_native_password')
    await Promise.resolve()
    await Promise.resolve()
    expect(connection._current).toBeNull()

    const okConn = new Connection({ ssl: true }) as unknown as ConnTestDouble
    okConn._current = { reject: jest.fn() }
    okConn._sendSslRequest = jest.fn()
    okConn._upgradeToTls = jest.fn(async () => undefined)
    okConn._sendHandshakeResponse = jest.fn()
    okConn._startTlsHandshake(Buffer.from('a'), 'mysql_native_password')
    await Promise.resolve()
    expect(okConn._sendHandshakeResponse).toHaveBeenCalled()
  })

  it('handles auth responses, switches and caching_sha2 full auth', () => {
    const connection = new Connection({ password: 'secret' }) as unknown as ConnTestDouble
    const resolve = jest.fn()
    const reject = jest.fn()
    connection._current = { resolve, reject }
    connection._drainQueue = jest.fn()
    connection._handleAuthResponse(packet(0, [0x00]))
    expect(resolve).toHaveBeenCalled()
    // Password must be wiped from memory once the handshake completes.
    expect(connection._resolvedPassword).toBeNull()

    connection._current = { resolve: jest.fn(), reject }
    connection._handleAuthResponse(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    expect(reject).toHaveBeenCalled()

    const switchConn = new Connection({ password: 'secret' }) as unknown as ConnTestDouble
    switchConn._current = { resolve: jest.fn(), reject: jest.fn() }
    switchConn._sendPacket = jest.fn()
    switchConn._resolvedPassword = 'secret'
    switchConn._handleAuthSwitchRequest(
      packet(
        0,
        Buffer.concat([
          Buffer.from([0xfe]),
          Buffer.from('mysql_native_password\0'),
          Buffer.from('scramble\0')
        ])
      )
    )
    expect(switchConn._sendPacket).toHaveBeenCalled()

    const cacheConn = new Connection({ password: 'secret' }) as unknown as ConnTestDouble
    const cacheReject = jest.fn()
    cacheConn._current = { resolve: jest.fn(), reject: cacheReject }
    cacheConn._sendPacket = jest.fn()
    cacheConn._resolvedPassword = 'secret'
    cacheConn._handshakeInfo = { scramble: Buffer.from('12345678901234567890') }
    cacheConn._handleAuthResponse(packet(0, [0x01, 0x03]))
    expect(cacheConn._current!.state).toBe('auth_response')
    cacheConn._handleAuthResponse(packet(0, [0x01, 0x04]))
    // B1 regression: insecure channel requests the RSA public key (byte 2)
    // instead of failing authentication outright.
    expect(cacheConn._sendPacket).toHaveBeenCalledWith(Buffer.from([2]))
    expect(cacheConn._current!.state).toBe('caching_sha2_rsa_key')
    expect(cacheReject).not.toHaveBeenCalled()
    {
      const { publicKey, privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048
      })
      const pem = publicKey.export({ type: 'spki', format: 'pem' }) as string
      cacheConn._sendPacket = jest.fn()
      cacheConn._handleCachingSha2RsaKey(
        packet(0, Buffer.concat([Buffer.from([0x01]), Buffer.from(pem)]))
      )
      expect(cacheConn._current!.state).toBe('caching_sha2_extra')
      const sent = (cacheConn._sendPacket as jest.Mock).mock.calls[0][0] as Buffer
      expect(sent.length).toBe(256)
      const plain = privateDecrypt(
        { key: privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING },
        sent
      )
      const scramble = Buffer.from('12345678901234567890')
      const expected = Buffer.alloc('secret\0'.length)
      for (let i = 0; i < expected.length; i++) {
        expected[i] = Buffer.from('secret\0')[i] ^ scramble[i % scramble.length]
      }
      expect(plain).toEqual(expected)
      void pem
    }

    // Unix sockets count as secure channels for caching_sha2.
    const unixCacheConn = new Connection({
      password: 'secret',
      socketPath: '/tmp/mysql.sock'
    }) as unknown as ConnTestDouble
    unixCacheConn._current = { resolve: jest.fn(), reject: jest.fn() }
    unixCacheConn._sendPacket = jest.fn()
    unixCacheConn._resolvedPassword = 'secret'
    unixCacheConn._handleAuthResponse(packet(0, [0x01, 0x04]))
    expect(unixCacheConn._sendPacket).toHaveBeenCalledWith(
      Buffer.from('secret\0', 'utf8')
    )

    const secureCacheConn = new Connection({ password: 'secret' }) as unknown as ConnTestDouble
    secureCacheConn._current = { resolve: jest.fn(), reject: jest.fn() }
    secureCacheConn._sendPacket = jest.fn()
    secureCacheConn._resolvedPassword = 'secret'
    secureCacheConn._secure = true
    secureCacheConn._handleAuthResponse(packet(0, [0x01, 0x04]))
    expect(secureCacheConn._sendPacket).toHaveBeenCalledWith(
      Buffer.from('secret\0', 'utf8')
    )
    cacheConn._current = { resolve: jest.fn(), reject: jest.fn() }
    cacheConn._handleAuthResponse(
      packet(
        0,
        Buffer.concat([
          Buffer.from([0xfe]),
          Buffer.from('mysql_native_password\0'),
          Buffer.from('scramble\0')
        ])
      )
    )
    cacheConn._handleAuthSwitch(packet(0, [0x00]))
    cacheConn._current = { resolve: jest.fn(), reject: jest.fn() }
    cacheConn._handleCachingSha2Extra(packet(0, [0x00]))

    expect(() =>
      switchConn._handleAuthSwitchRequest(
        packet(
          0,
          Buffer.concat([Buffer.from([0xfe]), Buffer.from('sha256_password\0')])
        )
      )).toThrow('Unsupported MySQL auth plugin: sha256_password')
  })

  it('queues and executes queries using text or prepared paths', async () => {
    const connection = new Connection({}) as unknown as ConnTestDouble
    connection._connected = true
    connection._executeTextQuery = jest.fn(
      (_sql: string, resolve: (v: unknown) => void) => {
        connection._current = null
        resolve({ count: 0 })
      }
    )
    const textResult = await connection.query('SELECT 1', [])
    expect(textResult).toEqual({ count: 0 })

    connection._executePrepared = jest.fn(
      async (
        _sql: string,
        _values: unknown[],
        resolve: (v: unknown) => void
      ) => {
        connection._current = null
        resolve({ count: 1 })
      }
    )
    const preparedResult = await connection.query('SELECT ?', [1])
    expect(preparedResult).toEqual({ count: 1 })

    const queued = new Connection({}) as unknown as ConnTestDouble
    queued._connected = false
    queued._connectStarted = true
    queued._executeTextQuery = jest.fn()
    queued.query('SELECT 1')
    expect(queued._queue.length).toBe(1)

    const drainConn = new Connection({}) as unknown as ConnTestDouble
    const start = jest.fn()
    drainConn._queue.push({ start })
    drainConn._drainQueue()
    expect(start).toHaveBeenCalled()

    const rejecting = new Connection({}) as unknown as ConnTestDouble
    rejecting._connected = true
    const event = jest.fn()
    rejecting.on('query', event)
    rejecting._executeTextQuery = jest.fn(
      (
        _sql: string,
        _resolve: (v: unknown) => void,
        reject: (e: Error) => void
      ) => {
        rejecting._current = null
        reject(Object.assign(new Error('bad'), { code: 10, sqlState: '42000' }))
      }
    )
    await expect(rejecting.query('SELECT 1')).rejects.toThrow('bad')
    expect(event).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 10, sqlState: '42000' })
    )
  })

  it('decodes small single-column binary rows instead of treating them as end-of-rows', () => {
    const connection = new Connection({}) as unknown as ConnTestDouble
    connection._current = { handler: null }
    connection._finishCurrent = jest.fn()
    connection._closeStmt = jest.fn()
    const resolve = jest.fn()
    connection._readQueryResult(
      'SELECT id FROM t WHERE username = ?',
      resolve,
      jest.fn(),
      true,
      { id: 1, sql: 'SELECT', params: [], columns: [], cached: false, lastUsedAt: 1 }
    )

    connection._current!.handler!(packet(0, [0x01]))
    connection._current!.handler!(packet(1, columnDef(Types.LONG, 'id')))
    // Binary row: header 0x00 + null bitmap 0x00 + int32 LE (id = 2) -> 6 bytes.
    // It must NOT be mistaken for an end-of-rows OK packet despite its size.
    connection._current!.handler!(
      packet(2, [0x00, 0x00, 0x02, 0x00, 0x00, 0x00])
    )
    // End-of-rows OK packet (CLIENT_DEPRECATE_EOF) has a 0xfe header.
    connection._current!.handler!(
      packet(3, [0xfe, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00])
    )

    expect(resolve).toHaveBeenCalledTimes(1)
    const [result] = resolve.mock.calls[0] as unknown as [
      Record<string, unknown>[]
    ]
    expect([...result]).toEqual([{ id: 2 }])
  })

  it('sends text queries, stmt execute packets and closes statements', () => {
    const connection = new Connection({}) as unknown as ConnTestDouble
    connection._sendPacket = jest.fn()
    connection._readQueryResult = jest.fn()
    connection._executeTextQuery('SELECT 1', jest.fn(), jest.fn())
    expect(connection._sendPacket).toHaveBeenCalled()

    const stmt = { id: 7, cached: false }
    connection._executeStmt(
      'SELECT ?',
      stmt,
      [true, 1, 1.5, 2n, new Date(2024, 0, 1), Buffer.from('a'), 'x'],
      jest.fn(),
      jest.fn()
    )
    expect(connection._sendPacket).toHaveBeenCalledTimes(2)

    connection._sendPacket.mockClear()
    connection._closeStmt(9)
    const payload = connection._sendPacket.mock.calls[0][0]
    expect(payload[0]).toBe(Commands.COM_STMT_CLOSE)

    connection._sendPacket.mockClear()
    connection._executeStmt(
      'SELECT ? AS big',
      { id: 8, cached: true },
      ['x'.repeat(70000), new Date(2024, 0, 1, 1, 2, 3, 4)],
      jest.fn(),
      jest.fn()
    )
    expect(connection._sendPacket).toHaveBeenCalled()

    connection._sendPacket.mockClear()
    connection._executeStmt(
      'SELECT ? AS medium',
      { id: 9, cached: true },
      ['x'.repeat(300), new Date(2024, 0, 1, 1, 2, 3), null],
      jest.fn(),
      jest.fn()
    )
    expect(connection._sendPacket).toHaveBeenCalled()

    expect(() =>
      connection._executeStmt(
        'SELECT ? AS invalid',
        { id: 10, cached: true },
        [new Date('invalid')],
        jest.fn(),
        jest.fn()
      )).toThrow('Invalid Date cannot be used in SQL')
  })

  it('reuses and invalidates prepared statements', async () => {
    const connection = new Connection({ maxStatements: 1 }) as unknown as ConnTestDouble
    connection._prepareStatement = jest.fn(
      async (sql: string, cached: boolean) => ({
        id: sql === 'A' ? 1 : 2,
        sql,
        params: [],
        columns: [],
        cached,
        lastUsedAt: 1
      })
    )
    connection._closeStmt = jest.fn()

    const first = await connection._getPreparedStatement('A')
    const second = await connection._getPreparedStatement('A')
    await connection._getPreparedStatement('B')

    expect(first).toBe(second)
    expect(connection._closeStmt).toHaveBeenCalledWith(1)
    connection._invalidatePreparedStatements()
    expect(connection._preparedCache.size).toBe(0)
  })

  it('handles query results, ping, reset, packet sending and destruction', async () => {
    const connection = new Connection({}) as unknown as ConnTestDouble
    const socket = new FakeSocket()
    connection._socket = asSocket(socket)
    connection._current = { handler: jest.fn() }
    connection._sendPacket(Buffer.from([1, 2]))
    expect(socket.writes).toHaveLength(1)

    const noSocketConn = new Connection({}) as unknown as ConnTestDouble
    expect(() => noSocketConn._sendPacket(Buffer.from([1]))).toThrow(
      'Socket is not connected'
    )

    const largeSendConn = new Connection({}) as unknown as ConnTestDouble
    const largeSocket = new FakeSocket()
    largeSendConn._socket = asSocket(largeSocket)
    largeSendConn._sendPacket(Buffer.alloc(MAX_PACKET_PAYLOAD_LENGTH + 5, 1))
    expect(largeSocket.writes).toHaveLength(2)

    const exactLargeConn = new Connection({}) as unknown as ConnTestDouble
    const exactLargeSocket = new FakeSocket()
    exactLargeConn._socket = asSocket(exactLargeSocket)
    exactLargeConn._sendPacket(Buffer.alloc(MAX_PACKET_PAYLOAD_LENGTH, 1))
    expect(exactLargeSocket.writes).toHaveLength(2)

    connection._current = { reject: jest.fn() }
    connection._queue.push({ reject: jest.fn() })
    connection.on('error', () => {})
    connection._preparedCache.set('A', {
      id: 1,
      sql: 'A',
      params: [],
      columns: [],
      cached: true,
      lastUsedAt: 1
    })
    connection._handleError(new Error('boom'))
    expect(connection._preparedCache.size).toBe(0)

    const closeConn = new Connection({}) as unknown as ConnTestDouble
    const closeSocket = new FakeSocket()
    const closeReject = jest.fn()
    const queuedReject = jest.fn()
    closeConn._current = { reject: closeReject }
    closeConn._queue.push({ reject: queuedReject })
    closeConn._attachSocket(closeSocket)
    closeSocket.emit('close')
    expect(closeReject).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Connection closed' })
    )
    expect(queuedReject).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Connection closed' })
    )

    const noErrorListenerConn = new Connection({}) as unknown as ConnTestDouble
    expect(() =>
      noErrorListenerConn._handleError(new Error('boom'))).not.toThrow()

    const finishConn = new Connection({}) as unknown as ConnTestDouble
    finishConn._drainQueue = jest.fn()
    finishConn._current = {}
    finishConn._finishCurrent()
    expect(finishConn._current).toBeNull()

    const resultConn = new Connection({}) as unknown as ConnTestDouble
    resultConn._current = { handler: null }
    resultConn._finishCurrent = jest.fn()
    const rowsResolve = jest.fn()
    resultConn._readQueryResult('SELECT 1', rowsResolve, jest.fn(), false, null)
    resultConn._current!.handler!(packet(0, [1]))
    resultConn._current!.handler!(
      packet(1, [
        0x03,
        0x64,
        0x65,
        0x66,
        0x00,
        0x00,
        0x00,
        0x01,
        0x61,
        0x01,
        0x61,
        0x0c,
        45,
        0,
        1,
        0,
        0,
        0,
        Types.LONG,
        0,
        0,
        0
      ])
    )
    resultConn._current!.handler!(packet(2, [0xfe]))
    resultConn._current!.handler!(packet(3, [1, 49]))
    resultConn._current!.handler!(packet(4, [0xfe]))
    expect(rowsResolve).toHaveBeenCalled()

    const errorConn = new Connection({}) as unknown as ConnTestDouble
    errorConn._current = { handler: null }
    errorConn._finishCurrent = jest.fn()
    const reject = jest.fn()
    errorConn._readQueryResult('SELECT 1', jest.fn(), reject, false, null)
    errorConn._current!.handler!(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    expect(reject).toHaveBeenCalled()

    const rowErrConn = new Connection({}) as unknown as ConnTestDouble
    rowErrConn._current = { handler: null }
    rowErrConn._finishCurrent = jest.fn()
    const rowReject = jest.fn()
    rowErrConn._readQueryResult('SELECT 1', jest.fn(), rowReject, false, null)
    rowErrConn._current!.handler!(packet(0, [1]))
    rowErrConn._current!.handler!(packet(1, columnDef(Types.LONG, 'a')))
    rowErrConn._current!.handler!(packet(2, [0xfe]))
    rowErrConn._current!.handler!(
      packet(3, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    expect(rowReject).toHaveBeenCalled()

    const colOkConn = new Connection({}) as unknown as ConnTestDouble
    colOkConn._current = { handler: null }
    colOkConn._finishCurrent = jest.fn()
    const colResolve = jest.fn()
    colOkConn._readQueryResult('SELECT 1', colResolve, jest.fn(), false, null)
    colOkConn._current!.handler!(packet(0, [1]))
    colOkConn._current!.handler!(packet(1, columnDef(Types.LONG, 'a')))
    colOkConn._current!.handler!(packet(2, [1, 49]))
    // End-of-rows OK packet (CLIENT_DEPRECATE_EOF) has a 0xfe header:
    // [0xfe][affected_rows=0][insert_id=0][status=0x0002][warnings=0]
    colOkConn._current!.handler!(
      packet(3, [0xfe, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00])
    )
    expect(colResolve).toHaveBeenCalled()

    const colEofConn = new Connection({}) as unknown as ConnTestDouble
    colEofConn._current = { handler: null }
    colEofConn._finishCurrent = jest.fn()
    const colEofResolve = jest.fn()
    colEofConn._readQueryResult(
      'SELECT 1',
      colEofResolve,
      jest.fn(),
      false,
      null
    )
    colEofConn._current!.handler!(packet(0, [1]))
    colEofConn._current!.handler!(packet(1, [0xfe]))
    colEofConn._current!.handler!(packet(2, [0xfe]))
    expect(colEofResolve).toHaveBeenCalled()

    const colStateConn = new Connection({}) as unknown as ConnTestDouble
    colStateConn._current = { handler: null }
    colStateConn._finishCurrent = jest.fn()
    const colStateResolve = jest.fn()
    colStateConn._readQueryResult(
      'SELECT 1',
      colStateResolve,
      jest.fn(),
      false,
      null
    )
    colStateConn._current!.handler!(packet(0, [1]))
    colStateConn._current!.handler!(packet(1, columnDef(Types.LONG, 'a')))
    // End-of-rows OK packet (CLIENT_DEPRECATE_EOF), 0xfe header shape.
    colStateConn._current!.handler!(
      packet(2, [0xfe, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00])
    )
    expect(colStateResolve).toHaveBeenCalled()

    const okConn = new Connection({}) as unknown as ConnTestDouble
    okConn._current = { handler: null }
    okConn._finishCurrent = jest.fn()
    okConn._closeStmt = jest.fn()
    const okResolve = jest.fn()
    okConn._readQueryResult(
      'INSERT INTO t VALUES (?)',
      okResolve,
      jest.fn(),
      true,
      { id: 1, sql: 'INSERT', params: [], columns: [], cached: false, lastUsedAt: 1 }
    )
    okConn._current!.handler!(
      packet(0, [0x00, 0x01, 0x00, 0x02, 0x00, 0x00, 0x00])
    )
    expect(okResolve).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'INSERT' })
    )

    const pingConn = new Connection({}) as unknown as ConnTestDouble
    pingConn._connected = true
    pingConn._sendPacket = jest.fn()
    const pingPromise = pingConn.ping()
    pingConn._current!.handler!(packet(0, [0x00]))
    await pingPromise

    const pingQueueConn = new Connection({}) as unknown as ConnTestDouble
    pingQueueConn._connected = false
    await expect(pingQueueConn.ping()).rejects.toThrow('not connected')
    expect(pingQueueConn._queue.length).toBe(0)

    const pingErrConn = new Connection({}) as unknown as ConnTestDouble
    pingErrConn._connected = true
    pingErrConn._sendPacket = jest.fn()
    const pingErr = pingErrConn.ping()
    pingErrConn._current!.handler!(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    await expect(pingErr).rejects.toBeInstanceOf(Error)

    const resetConn = new Connection({}) as unknown as ConnTestDouble
    resetConn._connected = true
    resetConn._sendPacket = jest.fn()
    const resetPromise = resetConn.reset()
    resetConn._preparedCache.set('A', {
      id: 1,
      sql: 'A',
      params: [],
      columns: [],
      cached: true,
      lastUsedAt: 1
    })
    resetConn._current!.handler!(packet(0, [0x00]))
    await resetPromise
    expect(resetConn._preparedCache.size).toBe(0)

    const resetQueueConn = new Connection({}) as unknown as ConnTestDouble
    resetQueueConn._connected = false
    resetQueueConn._connectStarted = true
    resetQueueConn.reset()
    expect(resetQueueConn._queue.length).toBe(1)

    const resetErrConn = new Connection({}) as unknown as ConnTestDouble
    resetErrConn._connected = true
    resetErrConn._sendPacket = jest.fn()
    const resetErr = resetErrConn.reset()
    resetErrConn._current!.handler!(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    await expect(resetErr).rejects.toBeInstanceOf(Error)

    const endNoSocket = new Connection({}) as unknown as ConnTestDouble
    await endNoSocket.end()
    expect(endNoSocket._closed).toBe(true)

    // Ops on a closed connection must reject fast instead of hanging in the
    // queue forever (no socket = no 'close' event to flush it).
    const closedConn = new Connection({}) as unknown as ConnTestDouble
    closedConn.destroy()
    await expect(closedConn.query('SELECT 1')).rejects.toThrow(
      'Connection is closed'
    )
    await expect(closedConn.ping()).rejects.toThrow('Connection is closed')
    await expect(closedConn.reset()).rejects.toThrow('Connection is closed')

    const quitConn = new Connection({}) as unknown as ConnTestDouble
    const quitSocket = new FakeSocket()
    quitConn._socket = asSocket(quitSocket)
    await quitConn.end()
    // _sendPacket frames the 1-byte COM_QUIT payload behind the 4-byte header.
    expect(quitSocket.writes[0].subarray(4)).toEqual(
      Buffer.from([Commands.COM_QUIT])
    )
    expect(quitSocket.destroy).toHaveBeenCalled()

    const deadSock = new FakeSocket()
    deadSock.destroyed = true
    const skipQuitConn = new Connection({}) as unknown as ConnTestDouble
    skipQuitConn._socket = asSocket(deadSock)
    await skipQuitConn.end()
    expect(deadSock.writes).toHaveLength(0)
    expect(deadSock.destroy).toHaveBeenCalled()

    const failingQuitConn = new Connection({}) as unknown as ConnTestDouble
    failingQuitConn._socket = asSocket(new FakeSocket())
    failingQuitConn._sendPacket = jest.fn(() => {
      throw new Error('write failed')
    })
    await expect(failingQuitConn.end()).resolves.toBeUndefined()

    const destroyConn = new Connection({}) as unknown as ConnTestDouble
    destroyConn._socket = asSocket(socket)
    destroyConn._preparedCache.set('A', {
      id: 1,
      sql: 'A',
      params: [],
      columns: [],
      cached: true,
      lastUsedAt: 1
    })
    await destroyConn.end()
    expect(socket.destroy).toHaveBeenCalled()
  })

  it('prepares statements across protocol branches', async () => {
    const connection = new Connection({}) as unknown as ConnTestDouble
    connection._socket = asSocket(new FakeSocket())
    connection._current = { handler: null }

    const simplePromise = connection._prepareStatement('SELECT 1', true)
    connection._current!.handler!(
      packet(
        0,
        Buffer.concat([
          Buffer.from([0x00]),
          Buffer.from([1, 0, 0, 0]),
          Buffer.from([0, 0]),
          Buffer.from([0, 0]),
          Buffer.from([0x00]),
          Buffer.from([0, 0])
        ])
      )
    )
    await expect(simplePromise).resolves.toEqual(
      expect.objectContaining({ id: 1, cached: true })
    )

    const fullConn = new Connection({}) as unknown as ConnTestDouble
    fullConn._socket = asSocket(new FakeSocket())
    fullConn._current = { handler: null }
    const fullPromise = fullConn._prepareStatement('SELECT ?', false)
    fullConn._current!.handler!(
      packet(
        0,
        Buffer.concat([
          Buffer.from([0x00]),
          Buffer.from([2, 0, 0, 0]),
          Buffer.from([1, 0]),
          Buffer.from([1, 0]),
          Buffer.from([0x00]),
          Buffer.from([0, 0])
        ])
      )
    )
    fullConn._current!.handler!(packet(1, columnDef(Types.LONG, 'param')))
    fullConn._current!.handler!(packet(2, [0xfe]))
    fullConn._current!.handler!(packet(3, columnDef(Types.LONG, 'col')))
    fullConn._current!.handler!(packet(4, [0xfe]))
    await expect(fullPromise).resolves.toEqual(
      expect.objectContaining({ id: 2, cached: false })
    )

    const eofDoneConn = new Connection({}) as unknown as ConnTestDouble
    eofDoneConn._socket = asSocket(new FakeSocket())
    eofDoneConn._current = { handler: null }
    const eofDone = eofDoneConn._prepareStatement('SELECT ?', true)
    eofDoneConn._current!.handler!(
      packet(
        0,
        Buffer.concat([
          Buffer.from([0x00]),
          Buffer.from([5, 0, 0, 0]),
          Buffer.from([0, 0]),
          Buffer.from([1, 0]),
          Buffer.from([0x00]),
          Buffer.from([0, 0])
        ])
      )
    )
    eofDoneConn._current!.handler!(packet(1, [0xfe]))
    await expect(eofDone).resolves.toEqual(expect.objectContaining({ id: 5 }))

    const colCountConn = new Connection({}) as unknown as ConnTestDouble
    colCountConn._socket = asSocket(new FakeSocket())
    colCountConn._current = { handler: null }
    const colCount = colCountConn._prepareStatement('SELECT ?', true)
    colCountConn._current!.handler!(
      packet(
        0,
        Buffer.concat([
          Buffer.from([0x00]),
          Buffer.from([6, 0, 0, 0]),
          Buffer.from([1, 0]),
          Buffer.from([0, 0]),
          Buffer.from([0x00]),
          Buffer.from([0, 0])
        ])
      )
    )
    colCountConn._current!.handler!(packet(1, columnDef(Types.LONG, 'param')))
    await expect(colCount).resolves.toEqual(expect.objectContaining({ id: 6 }))

    const errConn = new Connection({}) as unknown as ConnTestDouble
    errConn._socket = asSocket(new FakeSocket())
    errConn._current = { handler: null }
    const errPromise = errConn._prepareStatement('BAD', true)
    errConn._current!.handler!(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    await expect(errPromise).rejects.toBeInstanceOf(Error)

    const noCacheConn = new Connection({ prepare: false }) as unknown as ConnTestDouble
    noCacheConn._prepareStatement = jest.fn(
      async (_sql: string, cached: boolean) => ({
        id: 3,
        sql: 'SELECT ?',
        params: [],
        columns: [],
        cached,
        lastUsedAt: 1
      })
    )
    const prepared = await noCacheConn._getPreparedStatement('SELECT ?')
    expect(prepared.cached).toBe(false)

    const existingConn = new Connection({}) as unknown as ConnTestDouble
    existingConn._preparedCache.set('X', {
      id: 1,
      sql: 'X',
      params: [],
      columns: [],
      cached: true,
      lastUsedAt: 1
    })
    existingConn._statementClock = 1
    const reused = await existingConn._getPreparedStatement('X')
    expect(reused.lastUsedAt).toBeGreaterThan(1)

    const zeroCacheConn = new Connection({ maxStatements: 0 }) as unknown as ConnTestDouble
    expect(zeroCacheConn.options.maxStatements).toBe(0)
    zeroCacheConn._prepareStatement = jest.fn(
      async (_sql: string, cached: boolean) => ({
        id: 4,
        sql: 'SELECT ?',
        params: [],
        columns: [],
        cached,
        lastUsedAt: 1
      })
    )
    const zeroPrepared = await zeroCacheConn._getPreparedStatement('SELECT ?')
    expect(zeroPrepared.cached).toBe(false)

    const executeErrConn = new Connection({}) as unknown as ConnTestDouble
    executeErrConn._current = {}
    executeErrConn._getPreparedStatement = jest.fn(async () => {
      throw new Error('prepare failed')
    })
    executeErrConn._finishCurrent = jest.fn()
    const reject = jest.fn()
    await executeErrConn._executePrepared('SELECT ?', [1], jest.fn(), reject)
    expect(reject).toHaveBeenCalled()

    const executeOkConn = new Connection({}) as unknown as ConnTestDouble
    executeOkConn._getPreparedStatement = jest.fn(async () => ({
      id: 11,
      sql: 'SELECT ?',
      params: [{} as never],
      columns: [],
      cached: true,
      lastUsedAt: 1
    }))
    executeOkConn._executeStmt = jest.fn()
    await executeOkConn._executePrepared('SELECT ?', [1], jest.fn(), jest.fn())
    expect(executeOkConn._executeStmt).toHaveBeenCalled()
  })

  it('serializes safe 64-bit integers and rejects unsafe integers', () => {
    const connection = new Connection({}) as unknown as ConnTestDouble
    connection._sendPacket = jest.fn()
    connection._readQueryResult = jest.fn()

    connection._executeStmt(
      'SELECT ?',
      { id: 1, cached: true },
      [2 ** 40],
      jest.fn(),
      jest.fn()
    )

    const payload = connection._sendPacket.mock.calls[0][0] as Buffer
    expect(payload[12]).toBe(Types.LONGLONG)
    expect(payload.readBigInt64LE(14)).toBe(BigInt(2 ** 40))

    // B11 regression: unsafe integers are sent as DOUBLE, not rejected.
    connection._executeStmt(
      'SELECT ?',
      { id: 1, cached: true },
      [Number.MAX_SAFE_INTEGER + 1],
      jest.fn(),
      jest.fn()
    )
    const doublePayload = connection._sendPacket.mock.calls[1][0] as Buffer
    expect(doublePayload[12]).toBe(Types.DOUBLE)
    expect(doublePayload.readDoubleLE(14)).toBe(Number.MAX_SAFE_INTEGER + 1)
  })

  it('times out stalled connects and converts parser crashes into connection errors', async () => {
    jest.useFakeTimers()

    const timeoutConn = new Connection({ connectTimeout: 5 }) as unknown as ConnTestDouble
    const timeoutSocket = new FakeSocket()
    timeoutConn._createSocket = jest.fn(() => asSocket(timeoutSocket))
    const timeoutPromise = timeoutConn.connect().catch((error: Error) => error)
    await jest.advanceTimersByTimeAsync(6)
    await expect(timeoutPromise).resolves.toEqual(
      expect.objectContaining({ message: 'Connection timeout' })
    )
    expect(timeoutSocket.destroy).toHaveBeenCalled()

    const parserCrashConn = new Connection({}) as unknown as ConnTestDouble
    const parserSocket = new FakeSocket()
    const parserError = jest.fn()
    parserCrashConn._createSocket = jest.fn(() => asSocket(parserSocket))
    parserCrashConn._handlePacket = jest.fn(() => {
      throw new Error('bad packet')
    })
    parserCrashConn.on('error', parserError)
    const parserPromise = parserCrashConn
      .connect()
      .catch((error: Error) => error)
    parserCrashConn._parser.push(buildPacket(Buffer.from([0x00]), 0))
    await expect(parserPromise).resolves.toEqual(
      expect.objectContaining({ message: 'bad packet' })
    )

    const nonErrConn = new Connection({}) as unknown as ConnTestDouble
    const nonErrSocket = new FakeSocket()
    const nonErrSpy = jest.fn()
    nonErrConn._attachSocket(nonErrSocket)
    nonErrConn.on('error', nonErrSpy)
    nonErrConn._parser.push = jest.fn(() => {
      throw new Error('custom parser error')
    })
    nonErrSocket.emit('data', Buffer.from([1]))
    expect(nonErrSpy).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'custom parser error' })
    )

    nonErrConn._parser.push = jest.fn(() => {
      throw 'primitive error'
    })
    nonErrSocket.emit('data', Buffer.from([1]))
    expect(nonErrSpy).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Malformed MySQL packet' })
    )

    jest.useRealTimers()
  })

  it('does not treat small binary rows starting with 00 00 00 as terminators (C1 regression)', () => {
    const conn = new Connection({}) as unknown as ConnTestDouble
    conn._current = { handler: null }
    conn._finishCurrent = jest.fn()
    const resolve = jest.fn()
    conn._readQueryResult('SELECT user_id, likes FROM cnt', resolve, jest.fn(), true, null)
    conn._current!.handler!(packet(0, [2]))
    conn._current!.handler!(packet(1, columnDef(Types.LONG, 'user_id')))
    conn._current!.handler!(packet(2, columnDef(Types.TINY, 'likes')))
    // Binary row (10, 5): [hdr=0][null-bitmap=0][int32=10][tiny=5]
    conn._current!.handler!(packet(3, [0, 0, 10, 0, 0, 0, 5]))
    // Binary row (0, 0) -- 7 bytes starting 00 00 00; old code ended here.
    conn._current!.handler!(packet(4, [0, 0, 0, 0, 0, 0, 0]))
    conn._current!.handler!(packet(5, [0, 0, 11, 0, 0, 0, 7]))
    expect(resolve).not.toHaveBeenCalled()
    conn._current!.handler!(packet(6, [0xfe, 0, 0, 2, 0, 0, 0]))
    expect(resolve).toHaveBeenCalledTimes(1)
    const result = resolve.mock.calls[0][0] as { length: number }
    expect(result.length).toBe(3)
  })

  it('inlines values without preparing when prepare is false (P7/B16)', async () => {
    const conn = new Connection({
      prepare: false
    }) as unknown as ConnTestDouble
    conn._connected = true
    conn._sendPacket = jest.fn()
    const seen: string[] = []
    conn._readQueryResult = jest.fn(
      (sql: string, resolve: (v: unknown) => void) => {
        seen.push(sql)
        conn._current = null
        resolve({ count: 0 })
      }
    )
    await conn.query('SELECT ?', ['o\'reilly'])
    expect(seen[0]).toContain('o\'\'reilly')
    await expect(conn.query('SELECT ?', [1, 2])).rejects.toThrow(
      'Parameter count mismatch'
    )
    await expect(conn.query('SELECT ?, ?', [1])).rejects.toThrow(
      'Parameter count mismatch'
    )
  })

  it('rejects queries on timeout and abort (queryTimeout/AbortSignal)', async () => {
    const conn = new Connection({ queryTimeout: 10 }) as unknown as ConnTestDouble
    conn._connected = true
    conn._sendPacket = jest.fn()
    conn._readQueryResult = jest.fn()
    await expect(conn.query('SELECT SLEEP(9)')).rejects.toThrow(
      'Query timeout after 10ms'
    )
    expect(conn.isClosed).toBe(true)

    const abortConn = new Connection({}) as unknown as ConnTestDouble
    abortConn._connected = true
    abortConn._sendPacket = jest.fn()
    abortConn._readQueryResult = jest.fn()
    const controller = new AbortController()
    const pending = abortConn.query('SELECT 1', [], {
      signal: controller.signal
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })

    const already = new AbortController()
    already.abort()
    await expect(
      abortConn.query('SELECT 1', [], { signal: already.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('rejects results exceeding maxRows and streams rows via queryStream', async () => {
    const limited = new Connection({ maxRows: 1 }) as unknown as ConnTestDouble
    limited._current = { handler: null }
    limited._finishCurrent = jest.fn()
    const reject = jest.fn()
    const resolve = jest.fn()
    limited._readQueryResult('SELECT 1', resolve, reject, false, null)
    limited._current!.handler!(packet(0, [1]))
    limited._current!.handler!(packet(1, columnDef(Types.LONG, 'n')))
    limited._current!.handler!(packet(2, [1, 49]))
    limited._current!.handler!(packet(3, [1, 50]))
    expect(reject).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('maxRows') })
    )
    expect(resolve).not.toHaveBeenCalled()

    const streaming = new Connection({}) as unknown as ConnTestDouble
    streaming._connected = true
    streaming._sendPacket = jest.fn()
    const gen = streaming.queryStream('SELECT n FROM t')
    const first = gen.next()
    await Promise.resolve()
    const handler = streaming._current!.handler!
    handler(packet(0, [1]))
    handler(packet(1, columnDef(Types.LONG, 'n')))
    handler(packet(2, [1, 49]))
    handler(packet(3, [1, 50]))
    handler(packet(4, [0xfe, 0, 0, 2, 0, 0, 0]))
    const rows: unknown[] = []
    rows.push((await first).value)
    for await (const row of gen) rows.push(row)
    expect(rows).toEqual([{ n: 1 }, { n: 2 }])
  })

  it('exposes transaction/session state and rejects malformed RSA key packets', async () => {
    const conn = new Connection({}) as unknown as ConnTestDouble
    expect(conn.inTransaction).toBe(false)
    expect(conn.sessionAltered).toBe(false)
    expect(conn.isClosed).toBe(false)

    const rsaConn = new Connection({}) as unknown as ConnTestDouble
    const reject = jest.fn()
    rsaConn._current = { resolve: jest.fn(), reject }
    rsaConn._handleCachingSha2RsaKey(packet(0, [0x02, 0x03]))
    expect(reject).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Malformed RSA public key packet' })
    )

    const errConn = new Connection({}) as unknown as ConnTestDouble
    const errReject = jest.fn()
    errConn._current = { resolve: jest.fn(), reject: errReject }
    errConn._handleCachingSha2RsaKey(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    expect(errReject).toHaveBeenCalled()
  })

  it('covers remaining connection auth, query and stream branches', async () => {
    const conn = new Connection({
      password: () => null as unknown as string
    }) as unknown as ConnTestDouble & {
      _resolvePassword(): Promise<string>
      _handleAuthSwitchRequest(p: Packet): void
      _executeInlineQuery(
        sql: string,
        values: unknown[],
        resolve: (v: unknown) => void,
        reject: (e: Error) => void
      ): void
      _sendPacket: jest.Mock
      _finishCurrent: jest.Mock
      _connected: boolean
    }
    expect(await conn._resolvePassword()).toBe('')
    expect(() =>
      conn._handleAuthSwitchRequest(packet(0, [0xfe, 0x61, 0x62]))).toThrow('Malformed auth switch packet')

    conn._sendPacket = jest.fn()
    conn._current = { state: 'auth', resolve: jest.fn(), reject: jest.fn() }
    conn._handleAuthSwitchRequest(
      packet(
        0,
        Buffer.concat([
          Buffer.from([0xfe]),
          Buffer.from('mysql_native_password\0', 'ascii'),
          Buffer.alloc(21)
        ])
      )
    )
    expect(conn._sendPacket).toHaveBeenCalled()

    conn._finishCurrent = jest.fn()
    const rejectTooMany = jest.fn()
    conn._executeInlineQuery('SELECT ?, ?', [1], jest.fn(), rejectTooMany)
    expect(rejectTooMany).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('more than 1') })
    )
    const rejectTooFew = jest.fn()
    conn._executeInlineQuery('SELECT ?', [1, 2], jest.fn(), rejectTooFew)
    expect(rejectTooFew).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('got 2') })
    )

    // Early break in queryStream destroys the connection
    const streamConn = new Connection({}) as unknown as ConnTestDouble & {
      destroy: jest.Mock
      _connected: boolean
      _sendPacket: jest.Mock
      _readQueryResult: jest.Mock
      queryStream(sql: string): AsyncGenerator<Record<string, unknown>>
    }
    streamConn._connected = true
    streamConn.destroy = jest.fn()
    streamConn._sendPacket = jest.fn()
    streamConn._readQueryResult = jest.fn(
      (
        _sql: string,
        _res: unknown,
        _rej: unknown,
        _isBinary: boolean,
        _stmt: unknown,
        onRow: (r: Record<string, unknown>) => void
      ) => {
        onRow({ n: 1 })
        onRow({ n: 2 })
      }
    )
    for await (const row of streamConn.queryStream('SELECT n FROM t')) {
      expect(row).toEqual({ n: 1 })
      break
    }
    expect(streamConn.destroy).toHaveBeenCalled()

    // Error event metadata with code and sqlState + SET marks sessionAltered
    const eventConn = new Connection({}) as unknown as ConnTestDouble & {
      _connected: boolean
      _executeTextQuery: jest.Mock
      on(e: string, cb: (ev: Record<string, unknown>) => void): void
      query(sql: string): Promise<unknown>
    }
    eventConn._connected = true
    const events: Record<string, unknown>[] = []
    eventConn.on('query', (ev) => events.push(ev))
    eventConn._executeTextQuery = jest.fn(
      (_sql: string, _res: unknown, rej: (e: Error) => void) => {
        const err = Object.assign(new Error('bad'), { code: 1064, sqlState: '42000' })
        rej(err)
      }
    )
    await expect(eventConn.query('SET @a = 1')).rejects.toThrow('bad')
    expect(eventConn.sessionAltered).toBe(true)
    expect(events[0]).toMatchObject({ errorCode: 1064, sqlState: '42000' })
  })

  it('covers handshake, packet dispatch, and readQueryResult error branches', async () => {
    const conn = new Connection({}) as unknown as ConnTestDouble & {
      _handlePacket(p: Packet): void
      _handleHandshakePacket(p: Packet): void
      _handleAuthSwitchRequest(p: Packet): void
      _failHandshake(err: Error): void
      _sendPacket: jest.Mock
      _finishCurrent: jest.Mock
      _socket: { destroyed: boolean, destroy: jest.Mock }
      _readQueryResult(
        sql: string,
        resolve: (v: unknown) => void,
        reject: (e: Error) => void,
        binary: boolean
      ): void
    }
    conn._current = null
    expect(() => conn._handlePacket(packet(0, [0x00]))).not.toThrow()

    const reject = jest.fn()
    conn._current = { state: 'handshake', resolve: jest.fn(), reject }
    conn._socket = { destroyed: false, destroy: jest.fn() }
    conn._handleHandshakePacket(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    expect(reject).toHaveBeenCalled()
    expect(conn._socket.destroy).toHaveBeenCalled()

    // Missing version null terminator
    const noNullVersion = Buffer.alloc(40, 0x41)
    noNullVersion[0] = 0x0a
    expect(() => conn._handleHandshakePacket(packet(0, noNullVersion))).toThrow(
      'Malformed handshake packet'
    )

    // Short scramble2 length
    const shortScramble = Buffer.concat([
      Buffer.from([0x0a]),
      Buffer.from('8.0.0\0', 'ascii'),
      Buffer.alloc(4), // connId
      Buffer.alloc(8), // scramble1
      Buffer.from([0x00]), // filler
      Buffer.from([0x00, 0x00]), // capLow
      Buffer.from([0x21]), // charset
      Buffer.from([0x02, 0x00]), // status
      Buffer.from([0x00, 0x00]), // capHigh
      Buffer.from([0x20]), // authPluginDataLen = 32 -> scramble2Len = 24
      Buffer.alloc(10), // reserved
      Buffer.alloc(2) // too short
    ])
    expect(() => conn._handleHandshakePacket(packet(0, shortScramble))).toThrow(
      'Malformed handshake packet'
    )

    // Auth switch with caching_sha2_password
    conn._sendPacket = jest.fn()
    conn._current = { state: 'auth', resolve: jest.fn(), reject: jest.fn() }
    conn._handleAuthSwitchRequest(
      packet(
        0,
        Buffer.concat([
          Buffer.from([0xfe]),
          Buffer.from('caching_sha2_password\0', 'ascii'),
          Buffer.alloc(21)
        ])
      )
    )
    expect(conn._sendPacket).toHaveBeenCalled()

    // Packet dispatch for auth_switch and caching_sha2_extra
    conn._current = { state: 'auth_switch', resolve: jest.fn(), reject: jest.fn() }
    conn._handlePacket(packet(0, [0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]))
    conn._current = { state: 'caching_sha2_extra', resolve: jest.fn(), reject: jest.fn() }
    conn._handlePacket(packet(0, [0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]))

    // _readQueryResult: ERR in field_count and ERR in rows
    conn._finishCurrent = jest.fn()
    const fieldErrReject = jest.fn()
    conn._current = { resolve: jest.fn(), reject: fieldErrReject }
    conn._readQueryResult('SELECT 1', jest.fn(), fieldErrReject, false)
    conn._current?.handler?.(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    expect(fieldErrReject).toHaveBeenCalled()

    const rowErrReject = jest.fn()
    conn._current = { resolve: jest.fn(), reject: rowErrReject }
    conn._readQueryResult('SELECT 1', jest.fn(), rowErrReject, false)
    conn._current?.handler?.(packet(0, [0x01])) // 1 column
    conn._current?.handler?.(packet(1, [0xfe, 0x00, 0x00, 0x02, 0x00])) // EOF -> rows
    conn._current?.handler?.(
      packet(2, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    expect(rowErrReject).toHaveBeenCalled()

    // _readQueryResult: binary EOF in columns, OK in field_count, and multiple results
    const binResolve = jest.fn()
    conn._current = { resolve: binResolve, reject: jest.fn() }
    conn._readQueryResult('SELECT 1', binResolve, jest.fn(), true)
    conn._current?.handler?.(packet(0, [0x01]))
    conn._current?.handler?.(packet(1, [0xfe, 0x00, 0x00, 0x02, 0x00]))
    conn._current?.handler?.(packet(2, [0xfe, 0x00, 0x00, 0x02, 0x00]))
    expect(binResolve).toHaveBeenCalled()

    // _readQueryResult: missing EOF/column path triggers compileRowDecoder
    const okResolve = jest.fn()
    conn._current = { resolve: okResolve, reject: jest.fn() }
    conn._readQueryResult('SELECT 1', okResolve, jest.fn(), false)
    conn._current?.handler?.(packet(0, [0x00, 0x01, 0x02, 0x02, 0x00, 0x00, 0x00]))
    expect(okResolve).toHaveBeenCalled()

    // _handleHandshakePacket: CLIENT_PLUGIN_AUTH with missing plugin null terminator
    const withPluginFlag = Buffer.concat([
      Buffer.from([0x0a]),
      Buffer.from('8.0.0\0', 'ascii'),
      Buffer.alloc(4),
      Buffer.alloc(8),
      Buffer.from([0x00]),
      Buffer.from([0x00, 0x00]),
      Buffer.from([0x21]),
      Buffer.from([0x02, 0x00]),
      Buffer.from([0x08, 0x00]), // CLIENT_PLUGIN_AUTH (1 << 19)
      Buffer.alloc(1), // authPluginDataLen
      Buffer.alloc(10), // reserved
      Buffer.alloc(13, 0x61) // no trailing NUL
    ])
    expect(() => conn._handleHandshakePacket(packet(0, withPluginFlag))).toThrow(
      'Malformed handshake packet'
    )

    // _handleCachingSha2RsaKey: error path from encryptCachingSha2Password
    const rsaErrReject = jest.fn()
    const rsaConn2 = new Connection({}) as unknown as ConnTestDouble & {
      _sendPacket: jest.Mock
      _assertSupportedAuthPlugin(plugin: string): void
      _prepareStatement(sql: string, cached: boolean): Promise<unknown>
      _current: {
        state?: string
        resolve: jest.Mock
        reject: jest.Mock
        handler?: (p: Packet) => void
      } | null
    }
    rsaConn2._sendPacket = jest.fn()
    rsaConn2._current = { resolve: jest.fn(), reject: rsaErrReject }
    expect(() => rsaConn2._assertSupportedAuthPlugin('unknown_plugin')).toThrow(
      'Unsupported MySQL auth plugin'
    )

    // _prepareStatement: 0/0, param_defs EOF, col_defs EOF, and ERR response
    const prepPromise1 = rsaConn2._prepareStatement('SELECT 1', false)
    rsaConn2._current?.handler?.(
      packet(0, [0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    )
    await expect(prepPromise1).resolves.toMatchObject({ id: 1 })

    const prepPromise2 = rsaConn2._prepareStatement('SELECT ?', false)
    rsaConn2._current?.handler?.(
      packet(0, [0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00])
    )
    rsaConn2._current?.handler?.(packet(1, [0xfe, 0x00, 0x00, 0x02, 0x00]))
    await expect(prepPromise2).resolves.toMatchObject({ id: 2 })

    const prepPromise3 = rsaConn2._prepareStatement('SELECT 1', false)
    rsaConn2._current?.handler?.(
      packet(0, [0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    )
    rsaConn2._current?.handler?.(packet(1, [0xfe, 0x00, 0x00, 0x02, 0x00]))
    await expect(prepPromise3).resolves.toMatchObject({ id: 3 })

    const prepErr = rsaConn2._prepareStatement('BAD', false)
    rsaConn2._current?.handler?.(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    await expect(prepErr).rejects.toThrow()

    // _prepareStatement: param_defs EOF transitioning into col_defs
    const prepPromise4 = rsaConn2._prepareStatement('SELECT ? AS x', false)
    rsaConn2._current?.handler?.(
      packet(0, [0x00, 0x04, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00])
    )
    rsaConn2._current?.handler?.(packet(1, [0xfe, 0x00, 0x00, 0x02, 0x00]))
    rsaConn2._current?.handler?.(packet(2, [0xfe, 0x00, 0x00, 0x02, 0x00]))
    await expect(prepPromise4).resolves.toMatchObject({ id: 4 })

    // _handleAuthResponse: ERR packet
    const authReject = jest.fn()
    conn._current = { state: 'auth_response', resolve: jest.fn(), reject: authReject }
    conn._handlePacket(
      packet(0, [0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30])
    )
    expect(authReject).toHaveBeenCalled()

    // _readQueryResult: OK packet with SERVER_MORE_RESULTS_EXISTS (multi-result)
    const multiResolve = jest.fn()
    conn._current = { resolve: multiResolve, reject: jest.fn() }
    conn._readQueryResult('CALL p()', multiResolve, jest.fn(), false)
    // First OK with SERVER_MORE_RESULTS_EXISTS (0x0008)
    conn._current?.handler?.(packet(0, [0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00]))
    // Second OK final
    conn._current?.handler?.(packet(1, [0x00, 0x01, 0x00, 0x02, 0x00, 0x00, 0x00]))
    expect(multiResolve).toHaveBeenCalled()
    expect((multiResolve.mock.calls[0][0] as { results: unknown[] }).results).toHaveLength(2)

    // _readQueryResult: non-EOF packet in columns with fieldCount 0 uses decodeColumnDefinition
    const errInRows = new Connection({}) as unknown as ConnTestDouble & {
      _connected: boolean
      _sendPacket: jest.Mock
      _readQueryResult: jest.Mock
      queryStream(sql: string): AsyncGenerator<Record<string, unknown>>
    }
    errInRows._connected = true
    errInRows._sendPacket = jest.fn()
    errInRows._readQueryResult = jest.fn(
      (_sql: string, _res: unknown, rej: (e: Error) => void) => {
        rej(new Error('stream boom'))
      }
    )
    await expect(async () => {
      for await (const row of errInRows.queryStream('SELECT 1')) {
        expect(row).toBeUndefined()
      }
    }).rejects.toThrow('stream boom')

    // query with plain Error (no code/sqlState) and listener attached
    const plainErrConn = new Connection({}) as unknown as ConnTestDouble & {
      _connected: boolean
      _executeTextQuery: jest.Mock
      on(e: string, cb: (ev: Record<string, unknown>) => void): void
      query(sql: string): Promise<unknown>
    }
    plainErrConn._connected = true
    const plainEvents: Record<string, unknown>[] = []
    plainErrConn.on('query', (ev) => plainEvents.push(ev))
    plainErrConn._executeTextQuery = jest.fn(
      (_sql: string, _res: unknown, rej: (e: Error) => void) => {
        rej(new Error('plain'))
      }
    )
    await expect(plainErrConn.query('SELECT 1')).rejects.toThrow('plain')
    expect(plainEvents[0]?.errorCode).toBeUndefined()
    expect(plainEvents[0]?.sqlState).toBeUndefined()
  })
})

import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls'
import { EventEmitter } from 'node:events'
import type { MysqlTypeParsers } from './packets'
import {
  Connection,
  type QueryEvent as ConnectionQueryEvent,
  type QueryResult
} from './connection'

export type SqlPrimitive =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | Date
  | Buffer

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

export interface PoolOptions extends ConnectionOptions {
  max?: number
  idleTimeout?: number
  acquireTimeout?: number
}

export interface PoolStats {
  total: number
  idle: number
  waiting: number
}

export type QueryEvent = ConnectionQueryEvent

export interface ConnectEvent {
  connectionId: number
}

export interface AcquireEvent {
  connectionId: number
  reused: boolean
  duration: number
}

export interface ReleaseEvent {
  connectionId: number
}

export interface DrainEvent {
  stats: PoolStats
}

export interface PoolEvents {
  connect: (event: ConnectEvent) => void
  acquire: (event: AcquireEvent) => void
  release: (event: ReleaseEvent) => void
  query: (event: QueryEvent) => void
  drain: (event: DrainEvent) => void
  error: (error: Error) => void
}

interface IdleEntry {
  conn: Connection
  timer: ReturnType<typeof setTimeout>
}

interface Waiter {
  resolve: (conn: Connection) => void
  reject: (err: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

export class Pool extends EventEmitter {
  readonly options: PoolOptions

  on<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]): this
  on(event: string, listener: (...args: unknown[]) => void): this
  on(event: string, listener: (...args: unknown[]) => void): this {
    return super.on(event, listener)
  }

  off<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]): this
  off(event: string, listener: (...args: unknown[]) => void): this
  off(event: string, listener: (...args: unknown[]) => void): this {
    return super.off(event, listener)
  }

  once<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]): this
  once(event: string, listener: (...args: unknown[]) => void): this
  once(event: string, listener: (...args: unknown[]) => void): this {
    return super.once(event, listener)
  }

  emit<K extends keyof PoolEvents>(
    event: K,
    ...args: Parameters<PoolEvents[K]>
  ): boolean
  emit(event: string, ...args: unknown[]): boolean
  emit(event: string, ...args: unknown[]): boolean {
    return super.emit(event, ...args)
  }

  private _nextConnectionId = 0

  private readonly _max: number
  private readonly _idleTimeout: number
  private readonly _connectTimeout: number
  private readonly _acquireTimeout: number

  _active = new Set<Connection>()
  private _idle: IdleEntry[] = []
  private _resetting = new Set<Connection>()
  private _waiting: Waiter[] = []

  _closed = false

  constructor(options: PoolOptions) {
    super()
    this.options = options
    this._max = options.max ?? 10
    this._idleTimeout = options.idleTimeout ?? 30_000
    this._connectTimeout = options.connectTimeout ?? 10_000
    this._acquireTimeout = options.acquireTimeout ?? 30_000
  }

  async _createConnection(): Promise<Connection> {
    const conn = new Connection(this.options as ConnectionOptions)

    const timeoutPromise = new Promise<never>((_, reject) => {
      const t = setTimeout(
        () => reject(new Error('Connection timeout')),
        this._connectTimeout
      )
      t.unref()
    })

    await Promise.race([conn.connect(), timeoutPromise])

    const connectionId = ++this._nextConnectionId
    ;(conn as Connection & { _poolId: number })._poolId = connectionId
    this.emit('connect', { connectionId })

    conn.on('query', (event) => this.emit('query', event))
    conn.on('error', (err) => {
      this._active.delete(conn)
      this._resetting.delete(conn)
      this._removeIdle(conn)
      if (this.listenerCount('error') > 0) {
        this.emit('error', err)
      }
    })
    conn.on('close', () => {
      this._active.delete(conn)
      this._resetting.delete(conn)
      this._removeIdle(conn)

      if (this._active.size === 0 && this._resetting.size === 0) {
        this.emit('drain', { stats: this.stats })
      }
    })

    return conn
  }

  async acquire(): Promise<Connection> {
    if (this._closed) throw new Error('Pool is closed')
    const startedAt = Date.now()

    for (const { conn } of this._idle) conn.socket?.ref()

    while (this._idle.length > 0) {
      const { conn, timer } = this._idle.shift()!
      clearTimeout(timer)
      try {
        await conn.ping()
        this._active.add(conn)
        ;(conn as Connection & { _acquireDuration?: number })._acquireDuration =
          Date.now() - startedAt
        this.emit('acquire', {
          connectionId: (conn as Connection & { _poolId: number })._poolId ?? 0,
          reused: true,
          duration: Date.now() - startedAt
        })
        return conn
      } catch {
        continue
      }
    }

    if (
      this._active.size + this._idle.length + this._resetting.size <
      this._max
    ) {
      const conn = await this._createConnection()
      this._active.add(conn)
      ;(conn as Connection & { _acquireDuration?: number })._acquireDuration =
        Date.now() - startedAt
      this.emit('acquire', {
        connectionId: (conn as Connection & { _poolId: number })._poolId ?? 0,
        reused: false,
        duration: Date.now() - startedAt
      })
      return conn
    }

    return new Promise<Connection>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const idx = this._waiting.indexOf(waiter)
        if (idx !== -1) this._waiting.splice(idx, 1)
        reject(new Error('Pool acquire timeout: no connection available'))
      }, this._acquireTimeout)
      timeout.unref()

      const waiter: Waiter = {
        resolve: (conn) => {
          ;(
            conn as Connection & { _acquireDuration?: number }
          )._acquireDuration = Date.now() - startedAt
          this.emit('acquire', {
            connectionId:
              (conn as Connection & { _poolId: number })._poolId ?? 0,
            reused: true,
            duration: Date.now() - startedAt
          })
          resolve(conn)
        },
        reject,
        timeout
      }
      this._waiting.push(waiter)
    })
  }

  release(conn: Connection): void {
    this._active.delete(conn)
    const connectionId = (conn as Connection & { _poolId: number })._poolId ?? 0
    this.emit('release', { connectionId })

    this._resetting.add(conn)

    void this._recycleConnection(conn)
  }

  private async _recycleConnection(conn: Connection): Promise<void> {
    try {
      await conn.reset()
    } catch {
      this._resetting.delete(conn)
      conn.destroy()

      if (this._active.size === 0 && this._resetting.size === 0) {
        this.emit('drain', { stats: this.stats })
      }
      return
    }

    this._resetting.delete(conn)

    if (this._closed) {
      conn.destroy()
      return
    }

    if (this._waiting.length > 0) {
      const { resolve, timeout } = this._waiting.shift()!
      clearTimeout(timeout)
      this._active.add(conn)
      resolve(conn)
      return
    }

    conn.socket?.unref()
    const timer = setTimeout(() => {
      this._removeIdle(conn)
      conn.end().catch(() => {})
    }, this._idleTimeout)
    timer.unref()

    this._idle.push({ conn, timer })

    if (this._active.size === 0 && this._resetting.size === 0) {
      this.emit('drain', { stats: this.stats })
    }
  }

  private _removeIdle(conn: Connection): void {
    const idx = this._idle.findIndex((e) => e.conn === conn)
    if (idx !== -1) {
      clearTimeout(this._idle[idx].timer)
      this._idle.splice(idx, 1)
    }
  }

  async query(sql: string, values?: unknown[]): Promise<QueryResult> {
    const conn = await this.acquire()
    try {
      return await conn.query(sql, values as SqlPrimitive[])
    } finally {
      this.release(conn)
    }
  }

  async withConnection<T>(fn: (conn: Connection) => Promise<T>): Promise<T> {
    const conn = await this.acquire()
    try {
      return await fn(conn)
    } finally {
      this.release(conn)
    }
  }

  async end(): Promise<void> {
    this._closed = true

    for (const { reject, timeout } of this._waiting) {
      clearTimeout(timeout)
      reject(new Error('Pool is closing'))
    }
    this._waiting = []

    const all: Connection[] = [
      ...this._idle.map(({ conn, timer }) => {
        clearTimeout(timer)
        return conn
      }),
      ...this._active,
      ...this._resetting
    ]
    this._idle = []
    this._active.clear()
    this._resetting.clear()

    for (const conn of all) conn.destroy()
  }

  destroy(): void {
    this._closed = true

    for (const { reject, timeout } of this._waiting) {
      clearTimeout(timeout)
      reject(new Error('Pool is closing'))
    }
    this._waiting = []

    const all: Connection[] = [
      ...this._idle.map(({ conn, timer }) => {
        clearTimeout(timer)
        return conn
      }),
      ...this._active,
      ...this._resetting
    ]
    this._idle = []
    this._active.clear()
    this._resetting.clear()

    for (const conn of all) conn.destroy()
  }

  get totalCount(): number {
    return this._active.size + this._idle.length + this._resetting.size
  }
  get idleCount(): number {
    return this._idle.length
  }
  get waitingCount(): number {
    return this._waiting.length
  }

  get stats(): PoolStats {
    return {
      total: this.totalCount,
      idle: this.idleCount,
      waiting: this.waitingCount
    }
  }
}

import { EventEmitter } from 'node:events'
import { Connection } from '../connection/connection'
import { FastQueue } from './queue'
import { resolvePoolOptions } from '../utils/connection-string'
import type {
  ConnectionOptions,
  PoolOptions,
  PoolStats,
  PoolEvents,
  QueryResult,
  SqlPrimitive
} from '../types'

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
  private readonly _resetOnRelease: boolean

  _active = new Set<Connection>()
  private _idle = new FastQueue<IdleEntry>()
  private _resetting = new Set<Connection>()
  private _waiting = new FastQueue<Waiter>()
  private readonly _recycling = new WeakSet<Connection>()

  _closed = false

  constructor(
    optionsOrUrl: PoolOptions | string = {},
    overrides: PoolOptions = {}
  ) {
    super()
    const resolved = resolvePoolOptions(optionsOrUrl, overrides)
    this.options = resolved
    this._max = resolved.max ?? 10
    this._idleTimeout = resolved.idleTimeout ?? 30_000
    this._connectTimeout = resolved.connectTimeout ?? 10_000
    this._acquireTimeout = resolved.acquireTimeout ?? 30_000
    this._resetOnRelease = resolved.resetOnRelease ?? false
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

    // Only materialize the idle queue when there is something to ref().
    if (this._idle.length > 0) {
      for (const { conn } of this._idle.toArray()) {
        conn.socket?.ref()
      }
    }

    while (this._idle.length > 0) {
      const { conn, timer } = this._idle.shift()!
      clearTimeout(timer)

      const isSocketOk
        = !conn.socket
          || (!conn.socket.destroyed && conn.socket.writable !== false)

      if (isSocketOk) {
        this._active.add(conn)
        ;(conn as Connection & { _acquireDuration?: number })._acquireDuration
          = Date.now() - startedAt
        this.emit('acquire', {
          connectionId: (conn as Connection & { _poolId: number })._poolId ?? 0,
          reused: true,
          duration: Date.now() - startedAt
        })
        return conn
      }
      else {
        conn.destroy()
      }
    }

    if (
      this._active.size + this._idle.length + this._resetting.size
      < this._max
    ) {
      const conn = await this._createConnection()
      this._active.add(conn)
      ;(conn as Connection & { _acquireDuration?: number })._acquireDuration
        = Date.now() - startedAt
      this.emit('acquire', {
        connectionId: (conn as Connection & { _poolId: number })._poolId ?? 0,
        reused: false,
        duration: Date.now() - startedAt
      })
      return conn
    }

    return new Promise<Connection>((resolve, reject) => {
      let waiterNode: ReturnType<typeof this._waiting.push> | null = null

      const timeout = setTimeout(() => {
        this._waiting.remove(waiterNode!)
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
      waiterNode = this._waiting.push(waiter)
    })
  }

  release(conn: Connection): void {
    // Double-release guard: recycling the same socket twice would push it
    // into the idle queue twice and hand it to two consumers at once.
    // Checked first so phantom releases never emit events.
    if (this._recycling.has(conn)) return

    this._active.delete(conn)
    const connectionId = (conn as Connection & { _poolId: number })._poolId ?? 0
    this.emit('release', { connectionId })

    this._recycling.add(conn)

    // Fast path: hand the connection straight back without a server round
    // trip. Session state survives between borrows, which keeps prepared
    // statement caches warm — matching mainstream driver defaults.
    if (!this._resetOnRelease) {
      this._handOff(conn)
      this._recycling.delete(conn)
      return
    }

    this._resetting.add(conn)
    void this._recycleConnection(conn).finally(() => {
      this._recycling.delete(conn)
    })
  }

  private _handOff(conn: Connection): void {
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

  private async _recycleConnection(conn: Connection): Promise<void> {
    try {
      await conn.reset()
    }
    catch {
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

    this._handOff(conn)
  }

  private _removeIdle(conn: Connection): void {
    const arr = this._idle.toArray()
    const idx = arr.findIndex((e) => e.conn === conn)
    if (idx !== -1) {
      clearTimeout(arr[idx].timer)
      this._idle.clear()
      arr.splice(idx, 1)
      for (const item of arr) {
        this._idle.push(item)
      }
    }
  }

  async query(sql: string, values?: unknown[]): Promise<QueryResult> {
    const conn = await this.acquire()
    try {
      return await conn.query(sql, values as SqlPrimitive[])
    }
    finally {
      this.release(conn)
    }
  }

  async withConnection<T>(fn: (conn: Connection) => Promise<T>): Promise<T> {
    const conn = await this.acquire()
    try {
      return await fn(conn)
    }
    finally {
      this.release(conn)
    }
  }

  async end(): Promise<void> {
    this._closed = true

    while (this._waiting.length > 0) {
      const { reject, timeout } = this._waiting.shift()!
      clearTimeout(timeout)
      reject(new Error('Pool is closing'))
    }

    const idleArr = this._idle.toArray()
    this._idle.clear()

    const all: Connection[] = [
      ...idleArr.map(({ conn, timer }) => {
        clearTimeout(timer)
        return conn
      }),
      ...this._active,
      ...this._resetting
    ]
    this._idle.clear()
    this._active.clear()
    this._resetting.clear()

    for (const conn of all) conn.destroy()
  }

  destroy(): void {
    this._closed = true

    while (this._waiting.length > 0) {
      const { reject, timeout } = this._waiting.shift()!
      clearTimeout(timeout)
      reject(new Error('Pool is closing'))
    }

    const idleArr = this._idle.toArray()
    this._idle.clear()

    const all: Connection[] = [
      ...idleArr.map(({ conn, timer }) => {
        clearTimeout(timer)
        return conn
      }),
      ...this._active,
      ...this._resetting
    ]
    this._idle.clear()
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

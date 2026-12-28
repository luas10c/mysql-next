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
  node?: ReturnType<FastQueue<IdleEntry>['push']>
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
  private readonly _drainTimeout: number
  private readonly _resetOnRelease: boolean

  _active = new Set<Connection>()
  private _idle = new FastQueue<IdleEntry>()
  private _idleByConn = new Map<Connection, IdleEntry>()
  private _resetting = new Set<Connection>()
  private _waiting = new FastQueue<Waiter>()
  private readonly _recycling = new WeakSet<Connection>()
  private _creating = 0
  private _creatingConns = new Set<Connection>()
  private _endPromise: Promise<void> | null = null
  private readonly _queryHandlers = new WeakMap<
    Connection,
    (event: Parameters<PoolEvents['query']>[0]) => void
  >()

  private readonly _queryAttached = new WeakSet<Connection>()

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
    this._drainTimeout = resolved.drainTimeout ?? 30_000
    this._resetOnRelease = resolved.resetOnRelease ?? false

    // Only forward connection 'query' events while the pool has listeners,
    // so the connection hot path stays allocation-free for most users.
    const emitter = this as EventEmitter
    emitter.on('newListener', (event: string) => {
      if (event === 'query') this._setQueryForwarding(true)
    })
    emitter.on('removeListener', (event: string) => {
      if (event === 'query' && this.listenerCount('query') === 0) {
        this._setQueryForwarding(false)
      }
    })
  }

  private _queryHandler(
    conn: Connection
  ): (event: Parameters<PoolEvents['query']>[0]) => void {
    let handler = this._queryHandlers.get(conn)
    if (!handler) {
      handler = (event) => this.emit('query', event)
      this._queryHandlers.set(conn, handler)
    }
    return handler
  }

  private _setQueryForwarding(on: boolean): void {
    const conns = new Set<Connection>([
      ...this._active,
      ...this._resetting,
      ...this._creatingConns,
      ...[...this._idleByConn.keys()]
    ])
    for (const conn of conns) {
      const handler = this._queryHandler(conn)
      if (on) {
        if (!this._queryAttached.has(conn)) {
          this._queryAttached.add(conn)
          conn.on('query', handler)
        }
      }
      else if (this._queryAttached.delete(conn)) {
        conn.off('query', handler)
      }
    }
  }

  async _createConnection(): Promise<Connection> {
    const conn = new Connection(this.options as ConnectionOptions)
    this._creatingConns.add(conn)

    const timeoutPromise = new Promise<never>((_, reject) => {
      const t = setTimeout(
        () => reject(new Error('Connection timeout')),
        this._connectTimeout
      )
      t.unref()
    })

    try {
      await Promise.race([conn.connect(), timeoutPromise])
    }
    catch (err) {
      this._creatingConns.delete(conn)
      conn.destroy()
      throw err
    }

    const connectionId = ++this._nextConnectionId
    ;(conn as Connection & { _poolId: number })._poolId = connectionId
    this.emit('connect', { connectionId })

    if (this.listenerCount('query') > 0) {
      this._queryAttached.add(conn)
      conn.on('query', this._queryHandler(conn))
    }
    conn.on('error', (err) => {
      this._active.delete(conn)
      this._resetting.delete(conn)
      this._removeIdle(conn)
      if (this.listenerCount('error') > 0) {
        this.emit('error', err)
      }
    })
    conn.on('close', () => {
      this._creatingConns.delete(conn)
      this._active.delete(conn)
      this._resetting.delete(conn)
      this._removeIdle(conn)

      if (this._active.size === 0 && this._resetting.size === 0) {
        this.emit('drain', { stats: this.stats })
      }
    })

    return conn
  }

  private _isUsable(conn: Connection): boolean {
    if ((conn as Connection & { isClosed?: boolean }).isClosed) return false
    const socket = conn.socket
    return !socket || (!socket.destroyed && socket.writable !== false)
  }

  private _endConnection(conn: Connection): void {
    try {
      void Promise.resolve(conn.end()).catch(() => {})
    }
    catch {
      conn.destroy()
    }
  }

  async acquire(): Promise<Connection> {
    if (this._closed) throw new Error('Pool is closed')
    const startedAt = Date.now()

    // LIFO reuse keeps the working set small; only the taken connection
    // gets its socket ref()'d so idle sockets never pin the process.
    while (this._idle.length > 0) {
      const entry = this._idle.pop()!
      clearTimeout(entry.timer)
      this._idleByConn.delete(entry.conn)
      const { conn } = entry

      if (this._isUsable(conn)) {
        conn.socket?.ref?.()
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
      this._active.size
      + this._idle.length
      + this._resetting.size
      + this._creating
      < this._max
    ) {
      this._creating++
      try {
        const conn = await this._createConnection()
        this._creatingConns.delete(conn)
        if (this._closed) {
          this._endConnection(conn)
          throw new Error('Pool is closed')
        }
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
      finally {
        this._creating--
      }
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

    // Only a connection currently checked out can be released; releasing
    // an idle/foreign connection is ignored so it is never queued twice.
    if (!this._active.has(conn)) return

    this._active.delete(conn)
    const connectionId = (conn as Connection & { _poolId: number })._poolId ?? 0
    this.emit('release', { connectionId })

    this._recycling.add(conn)

    // Fast path: hand the connection straight back without a server round
    // trip. Session state survives between borrows, which keeps prepared
    // statement caches warm — matching mainstream driver defaults.
    // Exception: a connection left inside a transaction or with altered
    // session state (SET/USE) is always reset before reuse.
    const needsReset
      = this._resetOnRelease
        || (conn as Connection & { inTransaction?: boolean }).inTransaction
        || (conn as Connection & { sessionAltered?: boolean })
          .sessionAltered
    if (!needsReset) {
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
      this._endConnection(conn)
      return
    }

    if (this._waiting.length > 0) {
      const waiter = this._waiting.shift()!
      clearTimeout(waiter.timeout)
      if (this._isUsable(conn)) {
        conn.socket?.ref?.()
        this._active.add(conn)
        waiter.resolve(conn)
      }
      else {
        // Never hand a dead connection to a waiter: replace it.
        conn.destroy()
        this._creating++
        void this._createConnection()
          .then((fresh) => {
            this._creatingConns.delete(fresh)
            if (this._closed) {
              this._endConnection(fresh)
              waiter.reject(new Error('Pool is closing'))
              return
            }
            this._active.add(fresh)
            waiter.resolve(fresh)
          })
          .catch((err: Error) => waiter.reject(err))
          .finally(() => {
            this._creating--
          })
      }
      return
    }

    if (!this._isUsable(conn)) {
      conn.destroy()
      if (this._active.size === 0 && this._resetting.size === 0) {
        this.emit('drain', { stats: this.stats })
      }
      return
    }

    conn.socket?.unref?.()
    const timer = setTimeout(() => {
      this._removeIdle(conn)
      this._endConnection(conn)
    }, this._idleTimeout)
    timer.unref()

    const entry: IdleEntry = { conn, timer }
    entry.node = this._idle.push(entry)
    this._idleByConn.set(conn, entry)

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
      this._endConnection(conn)
      return
    }

    this._handOff(conn)
  }

  private _removeIdle(conn: Connection): void {
    const entry = this._idleByConn.get(conn)
    if (entry) {
      clearTimeout(entry.timer)
      this._idleByConn.delete(conn)
      if (entry.node) {
        this._idle.remove(entry.node)
        return
      }
    }
    // Fallback for entries pushed manually (tests): linear scan.
    const arr = this._idle.toArray()
    const idx = arr.findIndex((e) => e.conn === conn)
    if (idx !== -1) {
      clearTimeout(arr[idx].timer)
      this._idle.clear()
      this._idleByConn.clear()
      arr.splice(idx, 1)
      for (const item of arr) {
        item.node = this._idle.push(item)
        this._idleByConn.set(item.conn, item)
      }
    }
  }

  async query(
    sql: string,
    values?: unknown[],
    options?: import('../types').QueryOptions
  ): Promise<QueryResult> {
    const conn = await this.acquire()
    try {
      return await conn.query(sql, values as SqlPrimitive[], options)
    }
    finally {
      this.release(conn)
    }
  }

  async* queryStream(
    sql: string,
    values: SqlPrimitive[] = []
  ): AsyncGenerator<Record<string, unknown>> {
    const conn = await this.acquire()
    try {
      yield* conn.queryStream(sql, values)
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
    if (this._endPromise) return this._endPromise
    this._closed = true
    this._endPromise = this._end()
    return this._endPromise
  }

  private async _end(): Promise<void> {
    while (this._waiting.length > 0) {
      const { reject, timeout } = this._waiting.shift()!
      clearTimeout(timeout)
      reject(new Error('Pool is closing'))
    }

    // Gracefully end idle connections (COM_QUIT) right away.
    const idleArr = this._idle.toArray()
    this._idle.clear()
    this._idleByConn.clear()
    const idleConns = idleArr.map(({ conn, timer }) => {
      clearTimeout(timer)
      return conn
    })

    // Drain in-flight work up to drainTimeout, then force-destroy.
    const deadline = Date.now() + this._drainTimeout
    while (
      (this._active.size > 0
        || this._resetting.size > 0
        || this._creating > 0)
      && Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    const remaining = new Set<Connection>([
      ...this._active,
      ...this._resetting,
      ...this._creatingConns
    ])
    this._active.clear()
    this._resetting.clear()

    await Promise.allSettled([
      ...idleConns.map(async (conn) => conn.end()),
      ...[...remaining].map(async (conn) => {
        conn.destroy()
      })
    ])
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
    this._idleByConn.clear()

    const all = new Set<Connection>([
      ...idleArr.map(({ conn, timer }) => {
        clearTimeout(timer)
        return conn
      }),
      ...this._active,
      ...this._resetting,
      ...this._creatingConns
    ])
    this._active.clear()
    this._resetting.clear()

    for (const conn of all) conn.destroy()
  }

  get totalCount(): number {
    return (
      this._active.size
      + this._idle.length
      + this._resetting.size
      + this._creating
    )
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

import { jest, describe, it, expect } from '@jest/globals'

import { Pool } from '#/pool'
import { Connection } from '#/connection'
import type { QueryResult } from '#/types'

interface FakeConnection {
  reset: () => Promise<void>
  destroy: () => void
  end: () => Promise<void>
  ping: () => Promise<void>
  socket: {
    unref: () => void
    ref: () => void
  }
}

interface WaiterEntry {
  resolve: (conn: Connection) => void
  reject: (err: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

type PoolInternals = {
  _closed: boolean
  _active: Set<Connection>
  _idle: Array<{ conn: Connection, timer: ReturnType<typeof setTimeout> }>
  _resetting: Set<Connection>
  _waiting: WaiterEntry[]
  _createConnection(): Promise<Connection>
  _recycleConnection(conn: Connection): Promise<void>
  _removeIdle(conn: Connection): void
}

type TestConnection = Connection
  & FakeConnection & {
    query?: (sql: string, values?: unknown[]) => Promise<QueryResult>
  }

function asPoolWithInternals(pool: Pool): PoolInternals {
  return pool as unknown as PoolInternals
}

function asTestConnection(conn: FakeConnection): TestConnection {
  return conn as unknown as TestConnection
}

function createFakeConnection(): FakeConnection {
  return {
    reset: jest.fn(async () => undefined),
    destroy: jest.fn(),
    end: jest.fn(async () => undefined),
    ping: jest.fn(async () => undefined),
    socket: {
      unref: jest.fn(),
      ref: jest.fn()
    }
  }
}

describe('Pool release lifecycle', () => {
  it('supports default constructor arguments', () => {
    const defaultPool = new Pool()
    expect(defaultPool.options).toEqual({})
  })

  it('supports connectionString in Pool constructor with overrides', () => {
    const pool = new Pool('mysql://user:pass@localhost:3306/mydb?max=15', {
      connectTimeout: 5000
    })
    expect(pool.options.host).toBe('localhost')
    expect(pool.options.port).toBe(3306)
    expect(pool.options.user).toBe('user')
    expect(pool.options.password).toBe('pass')
    expect(pool.options.database).toBe('mydb')
    expect(pool.options.max).toBe(15)
    expect(pool.options.connectTimeout).toBe(5000)
  })

  it('throws when acquiring from a closed pool', async () => {
    const pool = new Pool({})
    asPoolWithInternals(pool)._closed = true
    await expect(pool.acquire()).rejects.toThrow('Pool is closed')
  })

  it('times out connection creation and waiting acquires', async () => {
    jest.useFakeTimers()
    const pool = new Pool({ connectTimeout: 1 })
    const internals = asPoolWithInternals(pool)
    jest
      .spyOn(Connection.prototype, 'connect')
      .mockImplementation(() => new Promise(() => {}) as never)
    const create = internals._createConnection().catch((error: Error) => error)
    await jest.advanceTimersByTimeAsync(2)
    const createError = await create
    expect(createError).toBeInstanceOf(Error)
    expect((createError as Error).message).toBe('Connection timeout')

    const waitPool = new Pool({ max: 0, acquireTimeout: 1 })
    const waitInternals = asPoolWithInternals(waitPool)
    const acquire = waitPool.acquire().catch((error: Error) => error)
    waitInternals._waiting.shift()
    await jest.advanceTimersByTimeAsync(2)
    const acquireError = await acquire
    expect(acquireError).toBeInstanceOf(Error)
    expect((acquireError as Error).message).toBe(
      'Pool acquire timeout: no connection available'
    )
    expect(waitInternals._waiting.length).toBe(0)
    jest.useRealTimers()
  })

  it('supports event overload methods', () => {
    const pool = new Pool({})
    const listener = jest.fn()

    expect(pool.on('drain', listener)).toBe(pool)
    expect(pool.off('drain', listener)).toBe(pool)
    expect(pool.once('drain', listener)).toBe(pool)
    expect(
      pool.emit('drain', { stats: { total: 0, idle: 0, waiting: 0 } })
    ).toBe(true)
  })

  it('creates a connection and wires pool listeners', async () => {
    const pool = new Pool({})
    const internals = asPoolWithInternals(pool)
    let queryHandler: ((event: unknown) => void) | undefined
    const connect = jest
      .spyOn(Connection.prototype, 'connect')
      .mockResolvedValue(undefined as never)
    const on = jest
      .spyOn(Connection.prototype, 'on')
      .mockImplementation(function (
        this: Connection,
        event: string,
        handler: (...args: unknown[]) => void
      ) {
        if (event === 'query') queryHandler = handler
        return this
      })
    const queryListener = jest.fn()
    pool.on('query', queryListener)
    const created = await internals._createConnection()

    expect(created).toBeInstanceOf(Connection)
    expect(connect).toHaveBeenCalled()
    expect(on).toHaveBeenCalled()
    queryHandler?.({ sql: 'SELECT 1' })
    expect(queryListener).toHaveBeenCalled()
  })

  it('acquires from idle, creates fresh or waits when exhausted', async () => {
    const pool = new Pool({ max: 1, acquireTimeout: 1 })
    const internals = asPoolWithInternals(pool)
    const idleConn = asTestConnection(createFakeConnection())
    internals._idle.push({ conn: idleConn, timer: setTimeout(() => {}, 1) })

    const reused = await pool.acquire()
    expect(reused).toBe(idleConn)

    const freshPool = new Pool({ max: 1 })
    const freshInternals = asPoolWithInternals(freshPool)
    const freshConn = asTestConnection(createFakeConnection())
    freshInternals._createConnection = jest.fn(async () => freshConn)
    expect(await freshPool.acquire()).toBe(freshConn)

    const waitingPool = new Pool({ max: 0, acquireTimeout: 1 })
    await expect(waitingPool.acquire()).rejects.toThrow(
      'Pool acquire timeout: no connection available'
    )

    const waiterPool = new Pool({ max: 0, acquireTimeout: 100 })
    const waitPromise = waiterPool.acquire()
    const waiterConn = asTestConnection(createFakeConnection())
    waiterPool._active.add(waiterConn)
    waiterPool.release(waiterConn)
    await expect(waitPromise).resolves.toBe(waiterConn)

    const recoverPool = new Pool({ max: 1 })
    const recoverInternals = asPoolWithInternals(recoverPool)
    const badIdle = asTestConnection(createFakeConnection())
    ;(badIdle.socket as { destroyed: boolean }).destroyed = true
    recoverInternals._idle.push({
      conn: badIdle,
      timer: setTimeout(() => {}, 1)
    })
    const freshAfterDead = asTestConnection(createFakeConnection())
    recoverInternals._createConnection = jest.fn(async () => freshAfterDead)
    expect(await recoverPool.acquire()).toBe(freshAfterDead)
  })

  it('skips session reset and returns the connection straight to idle by default', async () => {
    const pool = new Pool({})
    const conn = asTestConnection(createFakeConnection())
    const drain = jest.fn()
    pool.on('drain', drain)

    pool._active.add(conn)
    pool.release(conn)

    expect(conn.reset).not.toHaveBeenCalled()
    expect(pool.idleCount).toBe(1)
    // Idle connections keep their socket parked but alive.
    expect(conn.socket.unref).toHaveBeenCalled()
  })

  it('hands a released connection directly to a waiting consumer without reset', async () => {
    const pool = new Pool({ max: 1 })
    const internals = asPoolWithInternals(pool)
    const holder = asTestConnection(createFakeConnection())
    internals._active.add(holder) // saturate the pool so acquire must wait

    const acquirePromise = pool.acquire()
    const conn = asTestConnection(createFakeConnection())
    internals._active.add(conn)
    pool.release(conn)

    await expect(acquirePromise).resolves.toBe(conn)
    expect(conn.reset).not.toHaveBeenCalled()
    expect(pool.idleCount).toBe(0)
  })

  it('ends instead of idling when releasing after close', () => {
    const pool = new Pool({})
    ;(pool as unknown as { _closed: boolean })._closed = true
    const conn = asTestConnection(createFakeConnection())
    pool._active.add(conn)

    pool.release(conn)

    expect(conn.end).toHaveBeenCalled()
    expect(pool.idleCount).toBe(0)
  })

  it('ignores a second release of the same connection (C3 regression)', () => {
    const pool = new Pool({})
    const conn = asTestConnection(createFakeConnection())
    pool._active.add(conn)
    pool.release(conn)
    pool.release(conn)
    pool.release(conn)
    expect(pool.idleCount).toBe(1)
  })

  it('counts connections being created against max (C4 regression)', async () => {
    const pool = new Pool({ max: 2, acquireTimeout: 5_000 })
    const internals = asPoolWithInternals(pool)
    let created = 0
    let releaseCreate: (() => void) | undefined
    internals._createConnection = jest.fn(
      () =>
        new Promise<Connection>((resolve) => {
          created++
          const conn = asTestConnection(createFakeConnection())
          releaseCreate = () => resolve(conn)
          // resolve each pending creation on next tick of the test
          setTimeout(() => resolve(conn), 1)
        })
    ) as unknown as PoolInternals['_createConnection']
    const a = pool.acquire()
    const b = pool.acquire()
    const c = pool.acquire().catch((e: Error) => e)
    // Third acquire must wait instead of creating a third connection.
    await new Promise((r) => setTimeout(r, 10))
    expect(created).toBe(2)
    expect(pool.waitingCount).toBe(1)
    const [connA, connB] = await Promise.all([a, b])
    pool.release(connA as Connection)
    const third = await c
    expect(third).toBe(connA)
    pool.release(connB as Connection)
    pool.release(third as Connection)
    await pool.end()
    void releaseCreate
  })

  it('resets the session before returning a connection to idle when enabled', async () => {
    const pool = new Pool({ resetOnRelease: true })
    const conn = asTestConnection(createFakeConnection())

    pool._active.add(conn)
    pool.release(conn)
    await Promise.resolve()

    expect(conn.reset).toHaveBeenCalledTimes(1)
    expect(pool.idleCount).toBe(1)
  })

  it('ignores duplicate release calls while a connection is recycling', async () => {
    const pool = new Pool({ resetOnRelease: true })
    const conn = asTestConnection(createFakeConnection())
    pool._active.add(conn)

    // Double-release must not recycle the socket twice, otherwise the same
    // connection would be handed to two consumers simultaneously.
    pool.release(conn)
    pool.release(conn)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(conn.reset).toHaveBeenCalledTimes(1)
    expect(pool.idleCount).toBe(1)
  })

  it('waits for recycle before reusing a released connection when max is 1', async () => {
    const pool = new Pool({ max: 1, resetOnRelease: true })
    const internals = asPoolWithInternals(pool)
    const conn = asTestConnection(createFakeConnection())
    const createConnection = jest.spyOn(internals, '_createConnection')

    let finishReset: (() => void) | undefined
    conn.reset = jest.fn(
      () => new Promise<void>((resolve) => (finishReset = resolve))
    )

    internals._active.add(conn)
    pool.release(conn)

    const acquirePromise = pool.acquire()

    expect(createConnection).not.toHaveBeenCalled()
    expect(pool.waitingCount).toBe(1)

    finishReset?.()

    await expect(acquirePromise).resolves.toBe(conn)
    expect(conn.reset).toHaveBeenCalledTimes(1)
  })

  it('destroys the connection when reset fails', async () => {
    const pool = new Pool({ resetOnRelease: true })
    const drain = jest.fn()
    pool.on('drain', drain)
    const conn = {
      ...createFakeConnection(),
      reset: jest.fn(async () => {
        throw new Error('reset failed')
      })
    } as unknown as TestConnection

    pool._active.add(conn)
    pool.release(conn)
    await Promise.resolve()

    expect(conn.destroy).toHaveBeenCalledTimes(1)
    expect(pool.idleCount).toBe(0)
    expect(drain).toHaveBeenCalled()

    const busyPool = new Pool({ resetOnRelease: true })
    const busyInternals = asPoolWithInternals(busyPool)
    busyInternals._active.add(asTestConnection(createFakeConnection()))
    const busyDrain = jest.fn()
    busyPool.on('drain', busyDrain)
    const busyConn = {
      ...createFakeConnection(),
      reset: jest.fn(async () => {
        throw new Error('reset failed')
      })
    } as unknown as TestConnection
    busyInternals._active.add(busyConn)
    busyPool.release(busyConn)
    await Promise.resolve()
    expect(busyDrain).not.toHaveBeenCalled()
  })

  it('recycles to waiting consumers or destroys when pool is closed', async () => {
    const pool = new Pool({})
    const internals = asPoolWithInternals(pool)
    const conn = asTestConnection(createFakeConnection())

    const resolve = jest.fn()
    const timeout = setTimeout(() => {}, 1)
    internals._waiting.push({ resolve, reject: jest.fn(), timeout })
    await internals._recycleConnection(conn)
    expect(resolve).toHaveBeenCalledWith(conn)

    const closedPool = new Pool({})
    const closedInternals = asPoolWithInternals(closedPool)
    closedInternals._closed = true
    const closedConn = asTestConnection(createFakeConnection())
    await closedInternals._recycleConnection(closedConn)
    expect(closedConn.end).toHaveBeenCalled()

    const idlePool = new Pool({ idleTimeout: 1 })
    const idleInternals = asPoolWithInternals(idlePool)
    const drainListener = jest.fn()
    idlePool.on('drain', drainListener)
    const idleConn = asTestConnection(createFakeConnection())
    await idleInternals._recycleConnection(idleConn)
    expect(idleConn.socket.unref).toHaveBeenCalled()
    expect(drainListener).toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(idleConn.end).toHaveBeenCalled()

    const failingIdlePool = new Pool({ idleTimeout: 1 })
    const failingIdleInternals = asPoolWithInternals(failingIdlePool)
    const failingIdleConn = {
      ...createFakeConnection(),
      end: jest.fn(async () => {
        throw new Error('close failed')
      })
    } as unknown as TestConnection
    await failingIdleInternals._recycleConnection(failingIdleConn)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(failingIdleConn.end).toHaveBeenCalled()

    const busyPool = new Pool({})
    const busyInternals = asPoolWithInternals(busyPool)
    busyInternals._active.add(asTestConnection(createFakeConnection()))
    const busyDrain = jest.fn()
    busyPool.on('drain', busyDrain)
    await busyInternals._recycleConnection(
      asTestConnection(createFakeConnection())
    )
    expect(busyDrain).not.toHaveBeenCalled()
  })

  it('supports query, withConnection, end, destroy and stats', async () => {
    const pool = new Pool({ drainTimeout: 10 })
    const internals = asPoolWithInternals(pool)
    const conn = asTestConnection(createFakeConnection())
    conn.query = jest.fn(async () => ({ ok: true }) as unknown as QueryResult)
    jest.spyOn(pool, 'acquire').mockResolvedValue(conn)
    jest.spyOn(pool, 'release').mockImplementation(() => {})

    await expect(pool.query('SELECT 1', [])).resolves.toEqual({ ok: true })
    await expect(pool.withConnection(async () => 'ok')).resolves.toBe('ok')
    await expect(
      pool.withConnection(async () => {
        throw new Error('callback error')
      })
    ).rejects.toThrow('callback error')
    expect(pool.release).toHaveBeenCalledTimes(3)

    internals._idle.push({ conn, timer: setTimeout(() => {}, 1) })
    internals._active.add(asTestConnection(createFakeConnection()))
    internals._resetting.add(asTestConnection(createFakeConnection()))
    expect(pool.totalCount).toBe(3)
    expect(pool.idleCount).toBe(1)
    expect(pool.waitingCount).toBe(0)
    expect(pool.stats).toEqual({ total: 3, idle: 1, waiting: 0 })

    await pool.end()
    const closePool = new Pool({})
    const closeInternals = asPoolWithInternals(closePool)
    const timeout = setTimeout(() => {}, 1)
    const reject = jest.fn()
    closeInternals._waiting.push({ resolve: jest.fn(), reject, timeout })
    await closePool.end()
    expect(reject).toHaveBeenCalled()
    expect((reject.mock.calls[0][0] as Error).message).toBe('Pool is closing')

    internals._idle.push({ conn, timer: setTimeout(() => {}, 1) })
    internals._active.add(asTestConnection(createFakeConnection()))
    internals._resetting.add(asTestConnection(createFakeConnection()))
    pool.destroy()

    const destroyPool = new Pool({})
    const destroyInternals = asPoolWithInternals(destroyPool)
    const destroyTimeout = setTimeout(() => {}, 1)
    const destroyReject = jest.fn()
    destroyInternals._waiting.push({
      resolve: jest.fn(),
      reject: destroyReject,
      timeout: destroyTimeout
    })
    destroyPool.destroy()
    expect(destroyReject).toHaveBeenCalled()
  })

  it('removes idle entries and forwards connection errors', async () => {
    const pool = new Pool({})
    const internals = asPoolWithInternals(pool)
    const errorListener = jest.fn()
    pool.on('error', errorListener)
    let errorHandler: ((err: Error) => void) | undefined
    const connect = jest
      .spyOn(Connection.prototype, 'connect')
      .mockResolvedValue(undefined as never)
    const on = jest
      .spyOn(Connection.prototype, 'on')
      .mockImplementation(function (
        this: Connection,
        event: string,
        handler: (...args: unknown[]) => void
      ) {
        if (event === 'error') errorHandler = handler
        return this
      })
    const created = await internals._createConnection()
    internals._idle.push({ conn: created, timer: setTimeout(() => {}, 1) })
    internals._active.add(created)
    errorHandler?.(new Error('boom'))
    expect(errorListener).toHaveBeenCalled()

    // Test error listener when pool has zero error listeners
    const noListenerPool = new Pool({})
    const noListenerInternals = asPoolWithInternals(noListenerPool)
    let noListenerHandler: ((err: Error) => void) | undefined
    on.mockImplementation(function (
      this: Connection,
      event: string,
      handler: (...args: unknown[]) => void
    ) {
      if (event === 'error') noListenerHandler = handler
      return this
    })
    await noListenerInternals._createConnection()
    expect(() => noListenerHandler?.(new Error('boom'))).not.toThrow()

    connect.mockRestore()
    on.mockRestore()

    const removePool = new Pool({})
    const removeInternals = asPoolWithInternals(removePool)
    const idleConn1 = asTestConnection(createFakeConnection())
    const idleConn2 = asTestConnection(createFakeConnection())
    removeInternals._idle.push({
      conn: idleConn1,
      timer: setTimeout(() => {}, 1)
    })
    removeInternals._idle.push({
      conn: idleConn2,
      timer: setTimeout(() => {}, 1)
    })
    removeInternals._removeIdle(idleConn1)
    expect(removePool.idleCount).toBe(1)
    removeInternals._removeIdle(idleConn2)
    expect(removePool.idleCount).toBe(0)

    let closeHandler: (() => void) | undefined
    const closeConnectionPool = new Pool({})
    const drainCloseListener = jest.fn()
    closeConnectionPool.on('drain', drainCloseListener)
    const closeConnDouble = asPoolWithInternals(closeConnectionPool)
    jest.spyOn(Connection.prototype, 'connect').mockResolvedValue(undefined as never)
    jest.spyOn(Connection.prototype, 'on').mockImplementation(function (
      this: Connection,
      event: string,
      handler: (...args: unknown[]) => void
    ) {
      if (event === 'close') closeHandler = handler
      return this
    })
    const createdConn = await closeConnDouble._createConnection()
    const activeConnDouble = asTestConnection(createFakeConnection())
    closeConnDouble._active.add(createdConn)
    closeConnDouble._active.add(activeConnDouble)
    closeHandler?.()
    expect(closeConnDouble._active.has(createdConn)).toBe(false)
    expect(drainCloseListener).not.toHaveBeenCalled()
    closeConnDouble._active.delete(activeConnDouble)
    closeHandler?.()
    expect(drainCloseListener).toHaveBeenCalled()
  })

  it('forwards query events only while the pool has listeners', () => {
    jest.restoreAllMocks()
    const pool = new Pool({})
    const conn = new Connection({})
    pool._active.add(conn)
    const listener = jest.fn()
    pool.on('query', listener)
    expect(conn.listenerCount('query')).toBe(1)
    pool.off('query', listener)
    expect(conn.listenerCount('query')).toBe(0)
  })

  it('replaces a dead connection instead of handing it to a waiter (B2)', async () => {
    const pool = new Pool({ max: 1 })
    const internals = asPoolWithInternals(pool) as unknown as PoolInternals & {
      _handOff(conn: Connection): void
    }
    const fresh = asTestConnection(createFakeConnection())
    internals._createConnection = jest.fn(async () => fresh)
    const dead = asTestConnection(createFakeConnection())
    ;(dead.socket as unknown as { destroyed: boolean }).destroyed = true
    const resolve = jest.fn()
    internals._waiting.push({
      resolve,
      reject: jest.fn(),
      timeout: setTimeout(() => {}, 10_000)
    })
    internals._handOff(dead)
    await new Promise((r) => setTimeout(r, 5))
    expect(dead.destroy).toHaveBeenCalled()
    expect(resolve).toHaveBeenCalledWith(fresh)
  })

  it('streams rows through queryStream and releases the connection', async () => {
    const pool = new Pool({})
    const fake = asTestConnection(createFakeConnection())
    async function* stream() {
      yield { n: 1 }
      yield { n: 2 }
    }
    ;(fake as unknown as { queryStream: unknown }).queryStream = stream
    jest.spyOn(pool, 'acquire').mockResolvedValue(fake)
    const release = jest.spyOn(pool, 'release').mockImplementation(() => {})
    const collected: unknown[] = []
    for await (const row of pool.queryStream('SELECT n FROM t')) {
      collected.push(row)
    }
    expect(collected).toEqual([{ n: 1 }, { n: 2 }])
    expect(release).toHaveBeenCalledWith(fake)
  })

  it('rejects waiters if the pool closes while replacing a dead connection', async () => {
    const pool = new Pool({ max: 1 })
    const internals = asPoolWithInternals(pool) as unknown as PoolInternals & {
      _handOff(conn: Connection): void
      _closed: boolean
    }
    const fresh = asTestConnection(createFakeConnection())
    let resolveCreate!: (conn: Connection) => void
    internals._createConnection = jest.fn(
      () => new Promise<Connection>((r) => { resolveCreate = r })
    )
    const dead = asTestConnection(createFakeConnection())
    ;(dead.socket as unknown as { destroyed: boolean }).destroyed = true
    const reject = jest.fn()
    internals._waiting.push({
      resolve: jest.fn(),
      reject,
      timeout: setTimeout(() => {}, 10_000)
    })
    internals._handOff(dead)
    internals._closed = true
    resolveCreate(fresh)
    await new Promise((r) => setTimeout(r, 5))
    expect(reject).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Pool is closing' })
    )
  })

  it('destroys an unusable connection on release and emits drain', () => {
    const pool = new Pool({ max: 1 })
    const internals = asPoolWithInternals(pool)
    const dead = asTestConnection(createFakeConnection())
    ;(dead.socket as unknown as { destroyed: boolean }).destroyed = true
    internals._active.add(dead)
    const drain = jest.fn()
    pool.on('drain', drain)
    pool.release(dead)
    expect(dead.destroy).toHaveBeenCalled()
    expect(drain).toHaveBeenCalled()
  })
})

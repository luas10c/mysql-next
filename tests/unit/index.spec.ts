import { jest, afterEach, describe, it, expect } from '@jest/globals'

import mysql, {
  Connection as ExportedConnection,
  Pool as ExportedPool,
  MySQLError as ExportedMySQLError,
  buildQuery as exportedBuildQuery,
  escapeIdentifier,
  escapeValue,
  openTransaction as exportedOpenTransaction,
  parseConnectionString,
  mysql as namedMysql,
  withSavepoint as exportedWithSavepoint,
  withTransaction as exportedWithTransaction
} from '#/index'
import { Pool } from '#/pool'
import { Connection } from '#/connection'

describe('index api', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('parses connection strings and merges overrides', async () => {
    const query = jest
      .spyOn(Pool.prototype, 'query')
      .mockResolvedValue([] as never)
    const sql = mysql('mysql://user:pass@localhost:3306/db?ssl=true', {
      connectTimeout: 5
    })

    await sql`SELECT 1`

    expect(
      parseConnectionString('mysql://user:pass@localhost:3306/db?ssl=true')
    ).toMatchObject({
      host: 'localhost',
      port: 3306,
      user: 'user',
      password: 'pass',
      database: 'db',
      ssl: true
    })
    expect(parseConnectionString('mysql://localhost:3306')).toMatchObject({
      host: 'localhost',
      port: 3306
    })
    expect(parseConnectionString('mysql://localhost')).toMatchObject({
      host: 'localhost'
    })
    expect(parseConnectionString('mysql:///db')).toMatchObject({
      database: 'db'
    })
    expect(
      parseConnectionString(
        'mysql://user:pass@localhost/db?socketPath=%2Fvar%2Frun%2Fmysqld%2Fmysqld.sock'
      )
    ).toMatchObject({
      host: 'localhost',
      user: 'user',
      password: 'pass',
      database: 'db',
      socketPath: '/var/run/mysqld/mysqld.sock'
    })
    expect(query).toHaveBeenCalledWith('SELECT 1', [])

    expect(
      parseConnectionString(
        'mysql://user:pass@localhost:3306/db?ssl=false&rejectUnauthorized=false&connectTimeout=10'
      )
    ).toMatchObject({
      ssl: false,
      connectTimeout: 10
    })
  })

  it('exports public helpers and rejects invalid protocols', () => {
    expect(ExportedConnection).toBe(Connection)
    expect(ExportedPool).toBe(Pool)
    expect(ExportedMySQLError).toBeDefined()
    expect(typeof exportedBuildQuery).toBe('function')
    expect(typeof exportedWithTransaction).toBe('function')
    expect(typeof exportedWithSavepoint).toBe('function')
    expect(typeof exportedOpenTransaction).toBe('function')
    expect(namedMysql).toBe(mysql)
    expect(escapeIdentifier('users.id')).toBe('`users`.`id`')
    expect(escapeValue(1)).toBe('1')
    expect(() => parseConnectionString('postgres://localhost/db')).toThrow(
      'Unsupported protocol: postgres: (expected mysql:)'
    )
  })

  it('supports helper object and array forms', () => {
    const sql = mysql()

    expect(sql({ name: 'a' }).sql).toBe('(`name`) VALUES (?)')
    expect(sql({ name: 'a' }, 'update').sql).toBe('`name` = ?')
    expect(sql([1, 2]).sql).toBe('(?, ?)')
    expect(sql.identifier('users.id').name).toBe('`users`.`id`')
    expect(sql({ when: new Date(2024, 0, 1) }).values[0]).toBeInstanceOf(Date)
  })

  it('delegates pool lifecycle and connection stats', async () => {
    jest.spyOn(Pool.prototype, 'end').mockResolvedValue(undefined)
    const destroy = jest
      .spyOn(Pool.prototype, 'destroy')
      .mockImplementation(() => {})
    Object.defineProperty(Pool.prototype, 'totalCount', { get: () => 2 })
    Object.defineProperty(Pool.prototype, 'idleCount', { get: () => 1 })
    Object.defineProperty(Pool.prototype, 'waitingCount', { get: () => 3 })

    const sql = mysql({})

    expect(sql.connections).toEqual({ total: 2, idle: 1, waiting: 3 })
    await sql.end()
    sql.destroy()
    expect(destroy).toHaveBeenCalled()
  })

  it('supports transaction begin, reserve and direct connect', async () => {
    const directHandlers: Record<string, (...args: unknown[]) => void> = {}
    const connection = {
      query: jest.fn(async (value: string) => {
        if (value === 'START TRANSACTION' || value === 'COMMIT') return []
        return [{ ok: true }]
      }),
      ping: jest.fn(async () => undefined),
      end: jest.fn(async () => undefined),
      destroy: jest.fn(),
      on: jest.fn(function (this: Connection & { _closeHandler?: () => void }) {
        return this
      }),
      off: jest.fn(function (
        this: Connection & { _closeHandler?: () => void }
      ) {
        return this
      }),
      once: jest.fn(function (
        this: Connection & { _closeHandler?: () => void },
        _event: string,
        handler: () => void
      ) {
        this._closeHandler = handler
        return this
      })
    } as unknown as Connection & { _closeHandler?: () => void }

    jest
      .spyOn(Pool.prototype, 'withConnection')
      .mockImplementation(async (fn) => fn(connection))
    jest.spyOn(Pool.prototype, 'acquire').mockResolvedValue(connection)
    const release = jest
      .spyOn(Pool.prototype, 'release')
      .mockImplementation(() => {})
    jest.spyOn(Connection.prototype, 'connect').mockResolvedValue(connection)
    jest.spyOn(Connection.prototype, 'end').mockResolvedValue(undefined)
    jest.spyOn(Connection.prototype, 'destroy').mockImplementation(() => {})
    jest.spyOn(Connection.prototype, 'on').mockImplementation(function (
      this: Connection,
      event?: string,
      handler?: (...args: unknown[]) => void
    ) {
      if (event && handler) directHandlers[event] = handler
      return this
    })
    jest.spyOn(Connection.prototype, 'off').mockImplementation(function (
      this: Connection
    ) {
      return this
    })
    jest.spyOn(Connection.prototype, 'once').mockImplementation(function (
      this: Connection
    ) {
      return this
    })

    const sql = mysql({})
    const txResult = await sql.begin(async (tx) => tx`SELECT 1 AS ok`)
    expect(txResult).toEqual([{ ok: true }])

    const nestedResult = await sql.begin(async (tx) =>
      tx.begin(async (inner) => inner`SELECT 1 AS ok`))
    expect(nestedResult).toEqual([{ ok: true }])
    // C6 regression: nested begin must use a savepoint, not START TRANSACTION.
    const sentSql = (connection.query as unknown as {
      mock: { calls: string[][] }
    }).mock.calls.map((c) => c[0])
    expect(sentSql).toContain('SAVEPOINT sp_nested_1_0')
    // One START per top-level begin (txResult + nested outer); the nested
    // begin itself must not add another one.
    expect(sentSql.filter((s) => s === 'START TRANSACTION').length).toBe(2)

    const tx = await sql.begin()
    expect(tx({ foo: 'bar' }).sql).toBe('(`foo`) VALUES (?)')
    expect(tx([1, 2]).sql).toBe('(?, ?)')
    expect(tx({ foo: 'bar' }, 'update').sql).toBe('`foo` = ?')
    await tx.savepoint('step1', async () => 'ok')
    await tx.ping()
    await tx.commit()
    expect(release).toHaveBeenCalled()
    // C3 regression: a finished transaction handle must reject queries.
    await expect(tx`SELECT 1`).rejects.toThrow(
      'Transaction already committed or rolled back'
    )

    const txRollback = await sql.begin()
    await txRollback.rollback()

    const reserved = await sql.reserve()
    reserved.release()
    const releasesAfterFirst = release.mock.calls.length
    reserved.end()
    reserved.release()
    expect(release.mock.calls.length).toBe(releasesAfterFirst)
    // C3 regression: a released handle must reject queries.
    await expect(reserved`SELECT 1`).rejects.toThrow(
      'Connection handle already released'
    )
    await expect(reserved.ping()).rejects.toThrow(
      'Connection handle already released'
    )
    await expect(reserved.begin(async () => 1)).rejects.toThrow(
      'Connection handle already released'
    )

    const direct = await sql.connect()
    jest
      .spyOn(Connection.prototype, 'query')
      .mockImplementation(async (sqlText: string) =>
        sqlText.startsWith('SELECT') ? ([{ ok: true }] as never) : ([] as never))
    const directTx = await direct.begin(async (tx) => tx`SELECT 1 AS ok`)
    expect(directTx).toEqual([{ ok: true }])
    const queryListener = jest.fn()
    const errorListener = jest.fn()
    sql.on('query', queryListener)
    sql.on('error', errorListener)
    directHandlers.query?.({ sql: 'SELECT 1' })
    directHandlers.error?.(new Error('boom'))
    connection._closeHandler?.()
    await direct.end()
    direct.destroy()
    expect(queryListener).toHaveBeenCalled()
    expect(errorListener).toHaveBeenCalled()
  })

  it('supports direct client end and destroy cleanup paths', async () => {
    const connection = {
      query: jest.fn(async () => []),
      ping: jest.fn(async () => undefined),
      end: jest.fn(async () => undefined),
      destroy: jest.fn(),
      on: jest.fn(function (this: Connection) {
        return this
      }),
      off: jest.fn(function (this: Connection) {
        return this
      }),
      once: jest.fn(function (
        this: Connection,
        _event: string,
        handler: () => void
      ) {
        handler()
        return this
      })
    } as unknown as Connection

    jest.spyOn(Connection.prototype, 'connect').mockResolvedValue(connection)
    jest.spyOn(Connection.prototype, 'end').mockResolvedValue(undefined)
    jest.spyOn(Connection.prototype, 'destroy').mockImplementation(() => {})
    jest.spyOn(Connection.prototype, 'on').mockImplementation(function (
      this: Connection
    ) {
      return this
    })
    jest.spyOn(Connection.prototype, 'off').mockImplementation(function (
      this: Connection
    ) {
      return this
    })
    jest.spyOn(Connection.prototype, 'once').mockImplementation(function (
      this: Connection,
      _e: string,
      handler: () => void
    ) {
      handler()
      return this
    })

    const sql = mysql({})
    const direct = await sql.connect()
    await sql.end()
    await direct.end()
    direct.destroy()

    expect(Connection.prototype.connect).toHaveBeenCalled()
  })

  it('destroys tracked direct connections when root destroy is called', async () => {
    const connection = {
      on: jest.fn(function (this: Connection) {
        return this
      }),
      off: jest.fn(function (this: Connection) {
        return this
      }),
      once: jest.fn(function (this: Connection) {
        return this
      }),
      destroy: jest.fn()
    } as unknown as Connection

    jest.spyOn(Connection.prototype, 'connect').mockResolvedValue(connection)
    const destroy = jest
      .spyOn(Connection.prototype, 'destroy')
      .mockImplementation(() => {})
    jest.spyOn(Connection.prototype, 'on').mockImplementation(function (
      this: Connection
    ) {
      return this
    })
    jest.spyOn(Connection.prototype, 'off').mockImplementation(function (
      this: Connection
    ) {
      return this
    })
    jest.spyOn(Connection.prototype, 'once').mockImplementation(function (
      this: Connection
    ) {
      return this
    })

    const sql = mysql({})
    await sql.connect()
    sql.destroy()

    expect(destroy).toHaveBeenCalled()
  })

  it('ends direct connections through sql.end when still tracked', async () => {
    const connection = {
      on: jest.fn(function (this: Connection) {
        return this
      }),
      off: jest.fn(function (this: Connection) {
        return this
      }),
      once: jest.fn(function (this: Connection) {
        return this
      }),
      end: jest.fn(async () => undefined),
      destroy: jest.fn()
    } as unknown as Connection

    jest.spyOn(Connection.prototype, 'connect').mockResolvedValue(connection)
    jest.spyOn(Connection.prototype, 'end').mockResolvedValue(undefined)
    jest.spyOn(Connection.prototype, 'on').mockImplementation(function (
      this: Connection
    ) {
      return this
    })
    jest.spyOn(Connection.prototype, 'off').mockImplementation(function (
      this: Connection
    ) {
      return this
    })
    jest.spyOn(Connection.prototype, 'once').mockImplementation(function (
      this: Connection
    ) {
      return this
    })
    jest.spyOn(Pool.prototype, 'end').mockResolvedValue(undefined)

    const sql = mysql({})
    await sql.connect()
    await sql.end()
    expect(Connection.prototype.end).toHaveBeenCalled()
  })

  it('forwards pool event subscriptions', () => {
    const on = jest.spyOn(Pool.prototype, 'on')
    const off = jest.spyOn(Pool.prototype, 'off')
    const once = jest.spyOn(Pool.prototype, 'once')
    const sql = mysql({})
    const listener = jest.fn()

    expect(sql.on('query', listener)).toBe(sql)
    expect(sql.off('query', listener)).toBe(sql)
    expect(sql.once('query', listener)).toBe(sql)
    expect(on).toHaveBeenCalled()
    expect(off).toHaveBeenCalled()
    expect(once).toHaveBeenCalled()
  })
})

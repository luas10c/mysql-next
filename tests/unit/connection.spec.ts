import { jest, describe, it, expect } from '@jest/globals'
import { Connection } from '#/connection/connection'
import type { PreparedStatementCache } from '#/pool/statement-cache'

interface PreparedStatementTestEntry {
  id: number
  sql: string
  params: unknown[]
  columns: unknown[]
  cached: boolean
  lastUsedAt: number
}

interface ConnectionTestDouble {
  _prepareStatement: (
    sql: string,
    cached: boolean
  ) => Promise<PreparedStatementTestEntry>
  _getPreparedStatement: (sql: string) => Promise<PreparedStatementTestEntry>
  _closeStmt: (stmtId: number) => void
  _preparedCache: PreparedStatementCache
}

describe('Connection prepared statement lifecycle', () => {
  it('supports default constructor arguments', () => {
    const conn = new Connection()
    expect(conn.options).toEqual({})
  })

  it('supports connectionString in Connection constructor with overrides', () => {
    const conn = new Connection('mysql://user:pass@localhost:3306/mydb?connectTimeout=5000', {
      maxStatements: 50
    })
    expect(conn.options.host).toBe('localhost')
    expect(conn.options.port).toBe(3306)
    expect(conn.options.user).toBe('user')
    expect(conn.options.password).toBe('pass')
    expect(conn.options.database).toBe('mydb')
    expect(conn.options.connectTimeout).toBe(5000)
    expect(conn.options.maxStatements).toBe(50)
  })

  it('reuses cached prepared statements per connection', async () => {
    const connection = new Connection({}) as unknown as ConnectionTestDouble

    const prepare = jest.fn(async (sql: string, cached: boolean) => ({
      id: 1,
      sql,
      params: [],
      columns: [],
      cached,
      lastUsedAt: 1
    }))

    connection._prepareStatement = prepare

    const first = await connection._getPreparedStatement(
      'SELECT * FROM account WHERE id = ?'
    )
    const second = await connection._getPreparedStatement(
      'SELECT * FROM account WHERE id = ?'
    )

    expect(first).toBe(second)
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it('evicts the least recently used prepared statement', () => {
    const connection = new Connection({
      maxStatements: 1
    }) as unknown as ConnectionTestDouble

    const closeStmt = jest.fn()
    connection._closeStmt = closeStmt
    connection._preparedCache.set('SELECT 1', {
      id: 1,
      sql: 'SELECT 1',
      params: [],
      columns: [],
      cached: true,
      lastUsedAt: 1
    })
    connection._preparedCache.set('SELECT 2', {
      id: 2,
      sql: 'SELECT 2',
      params: [],
      columns: [],
      cached: true,
      lastUsedAt: 2
    })

    expect(closeStmt).toHaveBeenCalledWith(1)
    expect(connection._preparedCache.get('SELECT 1')).toBeUndefined()
    expect(connection._preparedCache.get('SELECT 2')).toBeDefined()
  })
})

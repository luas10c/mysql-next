import { jest, describe, it, expect } from '@jest/globals'
import { Connection } from '#/connection'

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
  _preparedStatements: Map<string, PreparedStatementTestEntry>
  _evictPreparedStatementsIfNeeded: (currentSql: string) => void
}

describe('Connection prepared statement lifecycle', () => {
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
    connection._preparedStatements.set('SELECT 1', {
      id: 1,
      sql: 'SELECT 1',
      params: [],
      columns: [],
      cached: true,
      lastUsedAt: 1
    })
    connection._preparedStatements.set('SELECT 2', {
      id: 2,
      sql: 'SELECT 2',
      params: [],
      columns: [],
      cached: true,
      lastUsedAt: 2
    })

    connection._evictPreparedStatementsIfNeeded('SELECT 2')

    expect(closeStmt).toHaveBeenCalledWith(1)
    expect(connection._preparedStatements.has('SELECT 1')).toBe(false)
    expect(connection._preparedStatements.has('SELECT 2')).toBe(true)
  })
})

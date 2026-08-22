import { describe, it, expect } from '@jest/globals'
import {
  parseConnectionString,
  resolveConnectionOptions,
  resolvePoolOptions
} from '#/utils/connection-string'

describe('connection-string utils', () => {
  it('parses all connection string parameters and handles boolean flags', () => {
    const url
      = 'mysql://user:pass@host.domain:3306/dbname?socketPath=%2Ftmp%2Fmysql.sock&connectTimeout=5000&max=20&idleTimeout=60000&acquireTimeout=15000&ssl=false&rejectUnauthorized=false'
    const parsed = parseConnectionString(url)

    expect(parsed.host).toBe('host.domain')
    expect(parsed.port).toBe(3306)
    expect(parsed.user).toBe('user')
    expect(parsed.password).toBe('pass')
    expect(parsed.database).toBe('dbname')
    expect(parsed.socketPath).toBe('/tmp/mysql.sock')
    expect(parsed.connectTimeout).toBe(5000)
    expect(parsed.max).toBe(20)
    expect(parsed.idleTimeout).toBe(60000)
    expect(parsed.acquireTimeout).toBe(15000)
    expect(parsed.ssl).toEqual({ rejectUnauthorized: false })
  })

  it('rejects unsupported protocols', () => {
    expect(() => parseConnectionString('postgres://localhost/db')).toThrow(
      'Unsupported protocol: postgres: (expected mysql:)'
    )
  })

  it('ignores invalid numeric params and preserves valid zero values', () => {
    const invalid = parseConnectionString(
      'mysql://localhost/db?max=abc&connectTimeout=1.5&idleTimeout=-10&acquireTimeout=NaN'
    )
    expect(invalid.max).toBeUndefined()
    expect(invalid.connectTimeout).toBeUndefined()
    expect(invalid.idleTimeout).toBeUndefined()
    expect(invalid.acquireTimeout).toBeUndefined()

    const zero = parseConnectionString('mysql://localhost/db?max=0')
    expect(zero.max).toBe(0)
  })

  it('resolves options for both connection and pool with overrides', () => {
    const connDefault = resolveConnectionOptions()
    expect(connDefault).toEqual({})

    const connOpt = resolveConnectionOptions(
      'mysql://user:pass@localhost:3306/db',
      { database: 'overridden' }
    )
    expect(connOpt.host).toBe('localhost')
    expect(connOpt.database).toBe('overridden')

    const connObj = resolveConnectionOptions(
      { host: '127.0.0.1' },
      { port: 3307 }
    )
    expect(connObj.host).toBe('127.0.0.1')
    expect(connObj.port).toBe(3307)

    const poolOpt = resolvePoolOptions(
      'mysql://user:pass@localhost:3306/db?max=5',
      { max: 10 }
    )
    expect(poolOpt.max).toBe(10)
  })
})

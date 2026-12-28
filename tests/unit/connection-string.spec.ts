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
    // S4 regression: ssl=false wins; rejectUnauthorized must not enable TLS.
    expect(parsed.ssl).toBe(false)
  })

  it('rejects unsupported protocols', () => {
    expect(() => parseConnectionString('postgres://localhost/db')).toThrow(
      'Unsupported protocol: postgres: (expected mysql:)'
    )
  })

  it('rejects invalid numeric params and preserves valid zero values', () => {
    expect(() =>
      parseConnectionString(
        'mysql://localhost/db?max=abc&connectTimeout=1.5&idleTimeout=-10&acquireTimeout=NaN'
      )).toThrow('Invalid value for connection parameter: connectTimeout')

    const zero = parseConnectionString('mysql://localhost/db?max=0')
    expect(zero.max).toBe(0)
  })

  it('rejects unknown params and ssl values instead of ignoring them (S2)', () => {
    expect(() =>
      parseConnectionString('mysql://localhost/db?ssl-mode=REQUIREDX')).toThrow('ssl-mode')
    expect(() =>
      parseConnectionString('mysql://localhost/db?unknown=1')).toThrow('Unsupported connection parameter: unknown')
    expect(() =>
      parseConnectionString('mysql://localhost/db?ssl=maybe')).toThrow('Invalid value for connection parameter: ssl')
    expect(
      parseConnectionString('mysql://localhost/db?ssl-mode=REQUIRED').ssl
    ).toBe(true)
    expect(
      parseConnectionString('mysql://localhost/db?ssl-mode=DISABLED').ssl
    ).toBe(false)
    expect(
      parseConnectionString('mysql://localhost/db?rejectUnauthorized=false')
        .ssl
    ).toEqual({ rejectUnauthorized: false })
    expect(
      parseConnectionString('mysql://localhost/db?ssl-mode=VERIFY_CA').ssl
    ).toEqual({ rejectUnauthorized: true })
    expect(() =>
      parseConnectionString('mysql://user:%E0%A4%A@localhost/db')).toThrow('Invalid connection string')
    expect(
      parseConnectionString('mysql://localhost/db?drainTimeout=250').drainTimeout
    ).toBe(250)
    expect(
      parseConnectionString(
        'mysql://localhost/db?ssl-mode=VERIFY_CA&rejectUnauthorized=false'
      ).ssl
    ).toEqual({ rejectUnauthorized: false })
  })

  it('does not leak the password in invalid URL errors (S3)', () => {
    let caught: unknown
    try {
      parseConnectionString('mysql://user:s3cret@host:99999/db')
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).not.toContain('s3cret')
    expect((caught as { input?: unknown }).input).toBeUndefined()
  })

  it('strips brackets from IPv6 hosts (B18)', () => {
    expect(parseConnectionString('mysql://user@[::1]:3306/db').host).toBe(
      '::1'
    )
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

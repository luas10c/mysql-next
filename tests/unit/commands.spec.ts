import { describe, it, expect } from '@jest/globals'
import {
  encodeDateTime,
  getMysqlType,
  buildTypeBuffer,
  buildValuesBuffer,
  buildExecutePayload
} from '#/commands/execute'
import { buildQueryPayload, inferCommand } from '#/commands/query'
import { buildPreparePayload, buildClosePayload } from '#/commands/prepare'
import { buildResetConnectionPayload } from '#/commands/reset'
import { buildPingPayload } from '#/commands/ping'
import { Types, Commands } from '#/utils/constants'

describe('Commands module', () => {
  it('encodes date times in all MySQL date precision formats', () => {
    const dateOnly = new Date(2024, 0, 15, 0, 0, 0, 0)
    const encodedDateOnly = encodeDateTime(dateOnly)
    expect(encodedDateOnly[0]).toBe(4)
    expect(encodedDateOnly.readUInt16LE(1)).toBe(2024)
    expect(encodedDateOnly[3]).toBe(1)
    expect(encodedDateOnly[4]).toBe(15)

    const dateSeconds = new Date(2024, 0, 15, 12, 30, 45, 0)
    const encodedSeconds = encodeDateTime(dateSeconds)
    expect(encodedSeconds[0]).toBe(7)
    expect(encodedSeconds[5]).toBe(12)
    expect(encodedSeconds[6]).toBe(30)
    expect(encodedSeconds[7]).toBe(45)

    const dateMs = new Date(2024, 0, 15, 12, 30, 45, 500)
    const encodedMs = encodeDateTime(dateMs)
    expect(encodedMs[0]).toBe(11)
    expect(encodedMs.readUInt32LE(8)).toBe(500000)

    expect(() => encodeDateTime(new Date('invalid'))).toThrow(
      'Invalid Date cannot be used in SQL'
    )
  })

  it('maps primitives to MySQL protocol types and validates limits', () => {
    expect(getMysqlType(null)).toBe(Types.NULL)
    expect(getMysqlType(undefined)).toBe(Types.NULL)
    expect(getMysqlType(true)).toBe(Types.TINY)
    expect(getMysqlType(123)).toBe(Types.LONG)
    expect(getMysqlType(0x100000000)).toBe(Types.LONGLONG)
    expect(getMysqlType(3.14)).toBe(Types.DOUBLE)
    expect(getMysqlType(100n)).toBe(Types.LONGLONG)
    expect(getMysqlType(new Date())).toBe(Types.DATETIME)
    expect(getMysqlType(Buffer.from('a'))).toBe(Types.BLOB)
    expect(getMysqlType('hello')).toBe(Types.VAR_STRING)

    expect(() => getMysqlType(NaN)).toThrow(
      'Non-finite numbers cannot be used in SQL'
    )
    expect(() => getMysqlType(Infinity)).toThrow(
      'Non-finite numbers cannot be used in SQL'
    )
    expect(() => buildValuesBuffer([NaN])).toThrow(
      'Non-finite numbers cannot be used in SQL'
    )
    // B11 regression: unsafe integers and huge numbers go as DOUBLE.
    expect(getMysqlType(Number.MAX_SAFE_INTEGER + 1)).toBe(Types.DOUBLE)
    expect(getMysqlType(1e300)).toBe(Types.DOUBLE)
    expect(getMysqlType(2 ** 53)).toBe(Types.DOUBLE)
    expect(buildValuesBuffer([2 ** 53])).toHaveLength(8)
    expect(getMysqlType(18446744073709551615n)).toBe(Types.LONGLONG)
    expect(buildTypeBuffer([18446744073709551615n])[1]).toBe(0x80)
    expect(buildValuesBuffer([18446744073709551615n]).readBigUInt64LE(0)).toBe(
      18446744073709551615n
    )
    expect(() => getMysqlType(18446744073709551616n)).toThrow(
      'out of 64-bit range'
    )
    // Unsupported param types must fail loudly instead of silently
    // serializing "[object Object]" or "1,2" into the wire protocol.
    expect(() => getMysqlType({ a: 1 } as never)).toThrow(
      'Unsupported parameter type: object'
    )
    expect(() => getMysqlType([1, 2] as never)).toThrow(
      'Unsupported parameter type: object'
    )
    expect(() => getMysqlType(Symbol('x') as never)).toThrow(
      'Unsupported parameter type: symbol'
    )
    expect(() => buildValuesBuffer([{ bad: true } as never])).toThrow(
      'Unsupported parameter type: object'
    )
  })

  it('builds type buffers and values buffers', () => {
    const values = [
      true,
      false,
      100,
      0x100000000,
      3.14,
      1000n,
      new Date(2024, 0, 1, 12, 0, 0, 0),
      new Date(2024, 0, 1, 12, 30, 15, 250),
      Buffer.from('hi'),
      'str',
      null
    ]
    const typeBuf = buildTypeBuffer(values)
    expect(typeBuf.length).toBe(values.length * 2)

    const valuesBuf = buildValuesBuffer(values)
    expect(valuesBuf).toBeInstanceOf(Buffer)

    const execPayload = buildExecutePayload(1, values)
    expect(execPayload[0]).toBe(Commands.COM_STMT_EXECUTE)
    expect(execPayload.readUInt32LE(1)).toBe(1)
  })

  it('builds payloads and infers command names', () => {
    expect(buildQueryPayload('SELECT 1')[0]).toBe(Commands.COM_QUERY)
    expect(buildPreparePayload('SELECT 1')[0]).toBe(Commands.COM_STMT_PREPARE)
    expect(buildClosePayload(5)[0]).toBe(Commands.COM_STMT_CLOSE)
    expect(buildResetConnectionPayload()).toEqual(
      Buffer.from([Commands.COM_RESET_CONNECTION])
    )
    expect(buildPingPayload()[0]).toBe(Commands.COM_PING)
    expect(inferCommand('SELECT * FROM users')).toBe('SELECT')
    expect(inferCommand('  INSERT INTO users...')).toBe('INSERT')
    expect(inferCommand('   ')).toBe('UNKNOWN')
    // B19 regression: leading comments are skipped.
    expect(inferCommand('/* comment */ SELECT 1')).toBe('SELECT')
    expect(inferCommand('-- note\nUPDATE t SET a = 1')).toBe('UPDATE')
    expect(inferCommand('# note\nDELETE FROM t')).toBe('DELETE')
    expect(inferCommand('/* unterminated')).toBe('UNKNOWN')
    expect(inferCommand('-- only a comment')).toBe('UNKNOWN')
  })
})

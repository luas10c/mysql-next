import { describe, it, expect } from '@jest/globals'

import { decodeBinaryRow, readBinaryValue } from '#/protocol/packets/binary-row'
import { decodeColumnDefinition } from '#/protocol/packets/column'
import { decodeERR } from '#/protocol/packets/err'
import { decodeOK } from '#/protocol/packets/ok'
import { decodeTextRow, getColumnKey, castTextValue } from '#/protocol/packets/text-row'
import type { ColumnInfo } from '#/types'
import { FieldFlags, Types } from '#/utils/constants'
import { writeLengthEncodedString } from '#/protocol/buffer-writer'
import { MySQLError } from '#/errors/mysql-error'
import { parseConnectionString } from '#/index'

function createColumn(name: string, columnType: number): ColumnInfo {
  return {
    name,
    nameAlias: name,
    table: '',
    tableAlias: '',
    schema: '',
    catalog: 'def',
    columnType,
    columnLength: 0,
    charsetNr: 45,
    flags: 0,
    decimals: 0
  }
}

function encodeTextValue(value: string): Buffer {
  const text = Buffer.from(value, 'utf8')
  return Buffer.concat([Buffer.from([text.length]), text])
}

describe('decodeTextRow', () => {
  it('returns DECIMAL as string by default', () => {
    const row = decodeTextRow(encodeTextValue('123.45'), [
      createColumn('price', Types.NEWDECIMAL)
    ])

    expect(row).toEqual({ price: '123.45' })
  })

  it('allows overriding DECIMAL parsing through mysql types', () => {
    const row = decodeTextRow(
      encodeTextValue('123.45'),
      [createColumn('price', Types.NEWDECIMAL)],
      {
        newdecimal: (raw) => Number(raw)
      }
    )

    expect(row).toEqual({ price: 123.45 })
  })

  it('allows overriding DECIMAL parser for legacy DECIMAL type ids', () => {
    const row = decodeTextRow(
      encodeTextValue('7.50'),
      [createColumn('price', Types.DECIMAL)],
      {
        decimal: (raw) => Number(raw)
      }
    )

    expect(row).toEqual({ price: 7.5 })
  })

  it('keeps FLOAT and DOUBLE as number', () => {
    const row = decodeTextRow(
      Buffer.concat([encodeTextValue('1.5'), encodeTextValue('2.5')]),
      [createColumn('ratio', Types.FLOAT), createColumn('total', Types.DOUBLE)]
    )

    expect(row).toEqual({ ratio: 1.5, total: 2.5 })
  })

  it('keeps zero dates as null', () => {
    const row = decodeTextRow(encodeTextValue('0000-00-00 00:00:00'), [
      createColumn('dt', Types.DATETIME)
    ])

    expect(row).toEqual({ dt: null })
  })

  it('returns invalid json as raw string', () => {
    const row = decodeTextRow(encodeTextValue('{invalid'), [
      createColumn('json', Types.JSON)
    ])

    expect(row).toEqual({ json: '{invalid' })
  })

  it('treats null length-encoded strings as null values', () => {
    const row = decodeTextRow(Buffer.from([0xff]), [
      createColumn('value', Types.VAR_STRING)
    ])

    expect(row).toEqual({ value: null })
  })

  it('falls back to name when nameAlias is empty string', () => {
    const col: ColumnInfo = { ...createColumn('original_name', Types.VAR_STRING), nameAlias: '' }
    expect(getColumnKey(col)).toBe('original_name')
    const row = decodeTextRow(encodeTextValue('value'), [col])
    expect(row).toEqual({ original_name: 'value' })
  })

  it('prefers nameAlias when decoding text rows', () => {
    const row = decodeTextRow(encodeTextValue('123'), [
      { ...createColumn('name', Types.LONG), nameAlias: 'alias' }
    ])

    expect(row).toEqual({ alias: 123 })
  })

  it('prefers nameAlias when decoding binary rows', () => {
    const row = decodeBinaryRow(
      Buffer.concat([
        Buffer.from([0x00]),
        Buffer.from([0x00]),
        Buffer.from([123, 0, 0, 0])
      ]),
      [{ ...createColumn('name', Types.LONG), nameAlias: 'alias' }]
    )

    expect(row).toEqual({ alias: 123 })
  })

  it('decodes protocol ok, err and column definition packets', () => {
    expect(
      decodeOK(Buffer.from([0x00, 0x01, 0x02, 0x02, 0x00, 0x00, 0x00]))
    ).toEqual({
      affectedRows: 1,
      lastInsertId: 2,
      statusFlags: 2,
      warnings: 0,
      message: ''
    })

    const err = decodeERR(
      Buffer.from([0xff, 0x15, 0x04, 0x23, 0x34, 0x32, 0x30, 0x30, 0x30, 0x78])
    )
    expect(err).toBeInstanceOf(MySQLError)
    expect(err.code).toBe(1045)
    expect(err.sqlState).toBe('42000')

    const columnPacket = Buffer.concat([
      writeLengthEncodedString('def'),
      writeLengthEncodedString('db'),
      writeLengthEncodedString('alias_t'),
      writeLengthEncodedString('table'),
      writeLengthEncodedString('alias_n'),
      writeLengthEncodedString('name'),
      Buffer.from([0x0c]),
      Buffer.from([45, 0]),
      Buffer.from([10, 0, 0, 0]),
      Buffer.from([Types.VAR_STRING]),
      Buffer.from([0, 0]),
      Buffer.from([0])
    ])

    expect(decodeColumnDefinition(columnPacket)).toMatchObject({
      catalog: 'def',
      schema: 'db',
      table: 'table',
      tableAlias: 'alias_t',
      name: 'name',
      nameAlias: 'alias_n',
      columnType: Types.VAR_STRING
    })

    const nullColumnPacket = Buffer.concat([
      Buffer.from([0xfb]),
      Buffer.from([0xfb]),
      Buffer.from([0xfb]),
      Buffer.from([0xfb]),
      Buffer.from([0xfb]),
      Buffer.from([0xfb]),
      Buffer.from([0x0c]),
      Buffer.from([45, 0]),
      Buffer.from([10, 0, 0, 0]),
      Buffer.from([Types.VAR_STRING]),
      Buffer.from([0, 0]),
      Buffer.from([0])
    ])
    expect(decodeColumnDefinition(nullColumnPacket)).toMatchObject({
      catalog: '',
      schema: '',
      table: '',
      tableAlias: '',
      name: '',
      nameAlias: ''
    })

    expect(
      decodeOK(Buffer.from([0x00, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00]))
    ).toEqual({
      affectedRows: 0,
      lastInsertId: 0,
      statusFlags: 0,
      warnings: 0,
      message: ''
    })
  })

  it('decodes common text and binary protocol values', () => {
    const textCols = [
      createColumn('tiny', Types.TINY),
      createColumn('big', Types.LONGLONG),
      createColumn('hugeBig', Types.LONGLONG),
      createColumn('dateOnly', Types.DATE),
      createColumn('json', Types.JSON),
      createColumn('dt', Types.DATETIME),
      createColumn('plain', Types.VAR_STRING)
    ]

    const textPayload = Buffer.concat([
      encodeTextValue('7'),
      encodeTextValue('12345'),
      encodeTextValue('999999999999999999999'),
      encodeTextValue('2024-05-10'),
      encodeTextValue('{"a":1}'),
      encodeTextValue('2024-01-02 03:04:05'),
      Buffer.from([0xfb])
    ])

    const textRow = decodeTextRow(textPayload, textCols)
    expect(textRow.tiny).toBe(7)
    expect(textRow.big).toBe(12345)
    expect(typeof textRow.hugeBig).toBe('bigint')
    expect(textRow.hugeBig).toBe(999999999999999999999n)
    expect(textRow.dateOnly).toBeInstanceOf(Date)
    expect(textRow.json).toEqual({ a: 1 })
    expect(textRow.dt).toBeInstanceOf(Date)
    expect(textRow.plain).toBeNull()

    expect(castTextValue('2024-05-10', createColumn('d', Types.DATE))).toBeInstanceOf(Date)
    expect(castTextValue('2024-05-10 12', createColumn('dt', Types.DATETIME))).toBeInstanceOf(Date)
    expect(castTextValue('2024-05-10 12:30', createColumn('dt', Types.DATETIME))).toBeInstanceOf(Date)
    expect(castTextValue('2024-05-10 12:30:45', createColumn('dt', Types.DATETIME))).toBeInstanceOf(Date)
    expect(castTextValue('2024-05-10 12:30:45.123456', createColumn('dt', Types.DATETIME))).toBeInstanceOf(Date)
    expect(castTextValue(null, createColumn('nil', Types.VAR_STRING))).toBeNull()

    const binaryCols = [
      { ...createColumn('u8', Types.TINY), flags: FieldFlags.UNSIGNED },
      createColumn('i16', Types.SHORT),
      createColumn('i32', Types.LONG),
      createColumn('i64', Types.LONGLONG),
      createColumn('f', Types.FLOAT),
      createColumn('d', Types.DOUBLE),
      createColumn('date', Types.DATETIME),
      createColumn('time', Types.TIME),
      createColumn('str', Types.VAR_STRING),
      createColumn('nil', Types.VAR_STRING)
    ]

    const float = Buffer.alloc(4)
    float.writeFloatLE(1.5, 0)
    const double = Buffer.alloc(8)
    double.writeDoubleLE(2.5, 0)
    const dt = Buffer.from([7, 0xe8, 0x07, 1, 2, 3, 4, 5])
    const time = Buffer.from([8, 0, 0, 0, 0, 0, 6, 7, 8])
    const binaryPayload = Buffer.concat([
      Buffer.from([0x00]),
      Buffer.from([0x00, 0x02]),
      Buffer.from([1]),
      Buffer.from([0x34, 0x12]),
      Buffer.from([0x78, 0x56, 0x34, 0x12]),
      Buffer.from([8, 0, 0, 0, 0, 0, 0, 0]),
      float,
      double,
      dt,
      time,
      encodeTextValue('abc')
    ])
    binaryPayload[2] = 0b00001000

    const binaryRow = decodeBinaryRow(binaryPayload, binaryCols)
    expect(binaryRow.u8).toBe(1)
    expect(binaryRow.i16).toBe(0x1234)
    expect(binaryRow.i32).toBe(0x12345678)
    expect(binaryRow.i64).toBe(8n)
    expect(binaryRow.f).toBeCloseTo(1.5)
    expect(binaryRow.d).toBeCloseTo(2.5)
    expect(binaryRow.date).toBeInstanceOf(Date)
    expect(binaryRow.time).toBe('06:07:08')
    expect(binaryRow.str).toBe('abc')
    expect(binaryRow.nil).toBeNull()
  })

  it('covers additional binary protocol numeric branches', () => {
    const columns = [
      createColumn('nullcol', Types.NULL),
      createColumn('tinySigned', Types.TINY),
      {
        ...createColumn('tinyUnsigned', Types.TINY),
        flags: FieldFlags.UNSIGNED
      },
      createColumn('yearSigned', Types.YEAR),
      {
        ...createColumn('yearUnsigned', Types.YEAR),
        flags: FieldFlags.UNSIGNED
      },
      createColumn('int24Signed', Types.INT24),
      {
        ...createColumn('int24Unsigned', Types.INT24),
        flags: FieldFlags.UNSIGNED
      },
      createColumn('timestamp', Types.TIMESTAMP),
      createColumn('dateOnly', Types.DATE),
      createColumn('decimal', Types.NEWDECIMAL),
      createColumn('timeZero', Types.TIME)
    ]

    const timestamp = Buffer.from([7, 0xe8, 0x07, 1, 2, 3, 4, 5])
    const dateOnly = Buffer.from([4, 0xe8, 0x07, 1, 2])
    const payload = Buffer.concat([
      Buffer.from([0x00]),
      Buffer.from([0x04, 0x00]),
      Buffer.from([0xff]),
      Buffer.from([0x7f]),
      Buffer.from([0x2c, 0x01]),
      Buffer.from([0x10, 0x00]),
      Buffer.from([0x20, 0x00, 0x00, 0x00]),
      Buffer.from([0x30, 0x00, 0x00, 0x00]),
      timestamp,
      dateOnly,
      encodeTextValue('12.34'),
      Buffer.from([0x00])
    ])

    const row = decodeBinaryRow(payload, columns)
    expect(row.nullcol).toBeNull()
    expect(row.tinySigned).toBe(-1)
    expect(row.tinyUnsigned).toBe(127)
    expect(row.yearSigned).toBe(300)
    expect(row.yearUnsigned).toBe(16)
    expect(row.int24Signed).toBe(32)
    expect(row.int24Unsigned).toBe(48)
    expect(row.timestamp).toBeInstanceOf(Date)
    expect(row.dateOnly).toBeInstanceOf(Date)
    expect(row.decimal).toBe('12.34')
    expect(row.timeZero).toBe('00:00:00')
  })

  it('covers null binary datetime/time and null-type values', () => {
    const dt4Buf = Buffer.from([4, 0xe8, 0x07, 5, 10])
    const dt7Buf = Buffer.from([7, 0xe8, 0x07, 5, 10, 12, 30, 45])
    const time8Buf = Buffer.from([8, 0, 0, 0, 0, 0, 1, 2, 3])
    const time12Buf = Buffer.from([12, 0, 0, 0, 0, 0, 1, 2, 3, 0x10, 0x27, 0, 0])

    const row = decodeBinaryRow(
      Buffer.concat([
        Buffer.from([0x00]),
        Buffer.from([0x00, 0x00]),
        Buffer.from([0x00]),
        Buffer.from([0x00]),
        Buffer.from([0xfb]),
        dt4Buf,
        dt7Buf,
        time8Buf,
        time12Buf
      ]),
      [
        createColumn('typedNull', Types.NULL),
        createColumn('dt', Types.DATETIME),
        createColumn('time', Types.TIME),
        createColumn('emptyStr', Types.VAR_STRING),
        createColumn('dt4', Types.DATETIME),
        createColumn('dt7', Types.DATETIME),
        createColumn('time8', Types.TIME),
        createColumn('time12', Types.TIME)
      ]
    )

    expect(row).toEqual({
      typedNull: null,
      dt: null,
      time: '00:00:00',
      emptyStr: null,
      dt4: new Date(2024, 4, 10, 0, 0, 0),
      dt7: new Date(2024, 4, 10, 12, 30, 45),
      time8: '01:02:03',
      time12: '01:02:03.010000'
    })

    const defaultRow = decodeBinaryRow(
      Buffer.concat([Buffer.from([0x00]), Buffer.from([0x00]), Buffer.from([5])]),
      [createColumn('num', Types.TINY)]
    )
    expect(defaultRow).toEqual({ num: 5 })
    expect(readBinaryValue(Buffer.from([5]), 0, createColumn('num', Types.TINY))).toEqual({ value: 5, bytesRead: 1 })
  })

  it('covers remaining decoder branches', () => {
    const errNoState = decodeERR(Buffer.from([0xff, 0x01, 0x00, 0x61]))
    expect(errNoState.sqlState).toBe('')

    const row = decodeTextRow(
      Buffer.concat([
        encodeTextValue('1'),
        encodeTextValue('2024'),
        encodeTextValue('hello')
      ]),
      [
        createColumn('int24', Types.INT24),
        createColumn('year', Types.YEAR),
        createColumn('plain', Types.STRING)
      ]
    )
    expect(row).toEqual({ int24: 1, year: 2024, plain: 'hello' })

    const cols = [
      { ...createColumn('ulong', Types.LONGLONG), flags: FieldFlags.UNSIGNED },
      createColumn('datetimeMs', Types.DATETIME),
      createColumn('timeMicros', Types.TIME),
      createColumn('float2', Types.FLOAT),
      createColumn('double2', Types.DOUBLE),
      createColumn('varchar', Types.VARCHAR)
    ]
    const float = Buffer.alloc(4)
    float.writeFloatLE(3.5, 0)
    const double = Buffer.alloc(8)
    double.writeDoubleLE(4.5, 0)
    const dt = Buffer.from([
      11, 0xe8, 0x07, 1, 2, 3, 4, 5, 0x40, 0x0d, 0x03, 0x00
    ])
    const time = Buffer.from([
      12, 1, 1, 0, 0, 0, 6, 7, 8, 0x40, 0x0d, 0x03, 0x00
    ])
    const payload = Buffer.concat([
      Buffer.from([0x00]),
      Buffer.from([0x00]),
      Buffer.from([9, 0, 0, 0, 0, 0, 0, 0]),
      dt,
      time,
      float,
      double,
      encodeTextValue('text')
    ])

    const binary = decodeBinaryRow(payload, cols)
    expect(binary.ulong).toBe(9n)
    expect(binary.datetimeMs).toBeInstanceOf(Date)
    expect(String(binary.timeMicros)).toContain('-')
    expect(binary.float2).toBeCloseTo(3.5)
    expect(binary.double2).toBeCloseTo(4.5)
    expect(binary.varchar).toBe('text')
  })
})

describe('parseConnectionString', () => {
  it('keeps url parsing compatible with external option overrides', () => {
    const parsed = parseConnectionString(
      'mysql://root:password@localhost:3306/auth?ssl=true'
    )

    expect(parsed).toMatchObject({
      host: 'localhost',
      port: 3306,
      user: 'root',
      password: 'password',
      database: 'auth',
      ssl: true
    })
  })
})

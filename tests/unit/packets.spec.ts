import { describe, it, expect } from '@jest/globals'

import { decodeBinaryRow, readBinaryValue } from '#/protocol/packets/binary-row'
import { decodeColumnDefinition } from '#/protocol/packets/column'
import { decodeERR } from '#/protocol/packets/err'
import { decodeOK } from '#/protocol/packets/ok'
import {
  compileRowDecoder,
  decodeCompiledRow,
  decodeTextRow,
  getColumnKey,
  castTextValue
} from '#/protocol/packets/text-row'
import type { ColumnInfo } from '#/types'
import { FieldFlags, Types } from '#/utils/constants'
import { writeLengthEncodedString } from '#/protocol/buffer-writer'
import { MySQLError } from '#/errors/mysql-error'
import { parseConnectionString } from '#/index'
import { encryptCachingSha2Password } from '#/protocol/auth'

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

    const bigOk = Buffer.alloc(1 + 1 + 9 + 2 + 2)
    bigOk[0] = 0x00
    bigOk[1] = 0x01
    bigOk[2] = 0xfe
    bigOk.writeBigUInt64LE(9007199254740993n, 3)
    bigOk.writeUInt16LE(2, 12)
    expect(decodeOK(bigOk).lastInsertId).toBe(9007199254740993n)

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
    expect(binaryRow.i64).toBe(8)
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
      11,
      0xe8,
      0x07,
      1,
      2,
      3,
      4,
      5,
      0x40,
      0x0d,
      0x03,
      0x00
    ])
    const time = Buffer.from([
      12,
      1,
      1,
      0,
      0,
      0,
      6,
      7,
      8,
      0x40,
      0x0d,
      0x03,
      0x00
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
    expect(binary.ulong).toBe(9)
    expect(binary.datetimeMs).toBeInstanceOf(Date)
    expect(String(binary.timeMicros)).toContain('-')
    expect(binary.float2).toBeCloseTo(3.5)
    expect(binary.double2).toBeCloseTo(4.5)
    expect(binary.varchar).toBe('text')
  })
})

describe('compiled row decoder', () => {
  function lenEnc(value: string | null): Buffer {
    if (value === null) return Buffer.from([0xfb])
    const b = Buffer.from(value, 'utf8')
    if (b.length < 0xfb) {
      return Buffer.concat([Buffer.from([b.length]), b])
    }
    if (b.length <= 0xffff) {
      const head = Buffer.alloc(3)
      head[0] = 0xfc
      head.writeUInt16LE(b.length, 1)
      return Buffer.concat([head, b])
    }
    const head = Buffer.alloc(9)
    head[0] = 0xfe
    head.writeBigUInt64LE(BigInt(b.length), 1)
    return Buffer.concat([head, b])
  }

  function buildRow(values: (string | null)[]): Buffer {
    return Buffer.concat(values.map(lenEnc))
  }

  it('decodes every column type through compiled readers', () => {
    const columns: ColumnInfo[] = [
      createColumn('txt', Types.VAR_STRING),
      createColumn('i', Types.LONG),
      createColumn('big', Types.LONGLONG),
      createColumn('huge', Types.LONGLONG),
      createColumn('edge', Types.LONGLONG),
      createColumn('hugeNeg', Types.LONGLONG),
      createColumn('neg', Types.LONGLONG),
      createColumn('f', Types.DOUBLE),
      createColumn('dec', Types.NEWDECIMAL),
      createColumn('json', Types.JSON),
      createColumn('dt', Types.DATETIME),
      createColumn('nul', Types.VAR_STRING),
      { ...createColumn('custom', Types.NEWDECIMAL), nameAlias: 'alias' }
    ]
    const typeParsers = {
      newdecimal: (raw: string) => Number(raw)
    }

    const payload = buildRow([
      'text',
      '42',
      '12345',
      '99999999999999999999',
      '9007199254740991',
      '-99999999999999999999',
      '-7',
      '2.5',
      '1.25',
      '{"ok":true}',
      '2024-06-15 10:20:30.5',
      null,
      '9.75'
    ])

    const decoder = compileRowDecoder(columns, typeParsers)
    expect(decoder.keys).toEqual([
      'txt',
      'i',
      'big',
      'huge',
      'edge',
      'hugeNeg',
      'neg',
      'f',
      'dec',
      'json',
      'dt',
      'nul',
      'alias'
    ])

    const row = decodeCompiledRow(payload, decoder)
    expect(row.txt).toBe('text')
    expect(row.i).toBe(42)
    expect(row.big).toBe(12345)
    expect(row.huge).toBe(99999999999999999999n)
    expect(row.edge).toBe(9007199254740991)
    expect(row.hugeNeg).toBe(-99999999999999999999n)
    expect(row.neg).toBe(-7)
    expect(row.f).toBe(2.5)
    expect(row.dec).toBe(1.25)
    expect(row.json).toEqual({ ok: true })
    expect(row.dt).toEqual(new Date(2024, 5, 15, 10, 20, 30, 500))
    expect(row.nul).toBeNull()
  })

  it('covers invalid json, zero dates and multi-byte string lengths', () => {
    const longText = 'y'.repeat(300) // forces the 0xfc length path
    const columns: ColumnInfo[] = [
      createColumn('longTxt', Types.VAR_STRING),
      createColumn('badJson', Types.JSON),
      createColumn('zeroDate', Types.DATETIME)
    ]

    const payload = buildRow([longText, '{broken', '0000-00-00 00:00:00'])
    const row = decodeCompiledRow(payload, compileRowDecoder(columns))

    expect(row.longTxt).toBe(longText)
    expect(row.badJson).toBe('{broken')
    expect(row.zeroDate).toBeNull()
  })

  it('matches legacy decodeTextRow output for identical payloads', () => {
    const columns: ColumnInfo[] = [
      createColumn('a', Types.LONG),
      createColumn('b', Types.VAR_STRING),
      createColumn('c', Types.FLOAT)
    ]
    const payload = buildRow(['7', 'hello', '3.5'])
    const keys = ['a', 'b', 'c']

    const legacy = decodeTextRow(payload, columns, {}, keys)
    const compiled = decodeCompiledRow(payload, compileRowDecoder(columns))
    expect(compiled).toEqual(legacy)
  })

  it('honors multi-byte length headers without requiring huge payloads', () => {
    // Synthetic frames exercise the 0xfc/0xfd/0xfe length encodings; the
    // decoder trusts the declared size exactly like it would on the wire.
    function frame(marker: number, declared: number, body: string): Buffer {
      const bodyBuf = Buffer.from(body, 'utf8')
      if (marker === 0xfc) {
        const head = Buffer.alloc(3)
        head[0] = marker
        head.writeUInt16LE(declared, 1)
        return Buffer.concat([head, bodyBuf])
      }
      if (marker === 0xfd) {
        const head = Buffer.alloc(4)
        head[0] = marker
        head[1] = declared & 0xff
        head[2] = (declared >> 8) & 0xff
        head[3] = (declared >> 16) & 0xff
        return Buffer.concat([head, bodyBuf])
      }
      const head = Buffer.alloc(9)
      head[0] = marker
      head.writeBigUInt64LE(BigInt(declared), 1)
      return Buffer.concat([head, bodyBuf])
    }

    const columns: ColumnInfo[] = [createColumn('v', Types.VAR_STRING)]
    const decoder = compileRowDecoder(columns)

    expect(
      decodeCompiledRow(frame(0xfc, 5, 'hello'), decoder).v
    ).toBe('hello')
    expect(
      decodeCompiledRow(frame(0xfd, 5, 'hello'), decoder).v
    ).toBe('hello')
    expect(
      decodeCompiledRow(frame(0xfe, 5, 'hello'), decoder).v
    ).toBe('hello')
  })

  it('handles null markers and rare types across every compiled reader', () => {
    const columns: ColumnInfo[] = [
      createColumn('i', Types.LONG),
      createColumn('big', Types.LONGLONG),
      createColumn('f', Types.FLOAT),
      createColumn('d', Types.DOUBLE),
      createColumn('dec', Types.NEWDECIMAL),
      createColumn('j', Types.JSON),
      createColumn('dateOnly', Types.DATE),
      createColumn('ts', Types.TIMESTAMP),
      createColumn('geom', Types.GEOMETRY),
      createColumn('typedNull', Types.NULL),
      { ...createColumn('cust', Types.DECIMAL), nameAlias: 'custAlias' }
    ]
    const typeParsers = { decimal: (raw: string) => Number(raw) }
    const decoder = compileRowDecoder(columns, typeParsers)

    // Every reader sees its own 0xfb null-marker branch.
    const allNull = Buffer.from(Array.from({ length: columns.length }, () => 0xfb))
    const expectedNulls = {
      i: null,
      big: null,
      f: null,
      d: null,
      dec: null,
      j: null,
      dateOnly: null,
      ts: null,
      geom: null,
      typedNull: null,
      custAlias: null
    }
    expect(decodeCompiledRow(allNull, decoder)).toEqual(expectedNulls)

    // The invalid 0xff marker maps to NULL too, mirroring the legacy decoder.
    const allFF = Buffer.from(Array.from({ length: columns.length }, () => 0xff))
    expect(decodeCompiledRow(allFF, decoder)).toEqual(expectedNulls)

    // Rare types through their specialized readers.
    const values = buildRow([
      '9',
      '-3',
      '0.5',
      '1.5',
      '2.25',
      '"str"',
      '2024-06-15',
      '2024-06-15 01:02:03',
      'raw-bytes',
      'ignored',
      '77'
    ])
    const row = decodeCompiledRow(values, decoder)
    expect(row.i).toBe(9)
    expect(row.big).toBe(-3)
    expect(row.f).toBe(0.5)
    expect(row.d).toBe(1.5)
    expect(row.dec).toBe('2.25')
    expect(row.j).toBe('str')
    expect(row.dateOnly).toEqual(new Date(2024, 5, 15))
    expect(row.ts).toEqual(new Date(2024, 5, 15, 1, 2, 3))
    expect(row.geom).toEqual(Buffer.from('raw-bytes'))
    expect(row.typedNull).toBe('ignored')
    expect(row.custAlias).toBe(77)

    // Empty string cell stays an empty string (not null).
    const empty = decodeCompiledRow(buildRow(['']), compileRowDecoder([
      createColumn('s', Types.VAR_STRING)
    ]))
    expect(empty.s).toBe('')
  })
})

describe('binary columns (C5 regression)', () => {
  const rawBytes = Buffer.from([0xff, 0x00, 0xfe, 0x80])

  it('returns Buffer for BLOB and charset-63 columns in text protocol', () => {
    const payload = Buffer.concat([Buffer.from([rawBytes.length]), rawBytes])
    const blobRow = decodeCompiledRow(
      payload,
      compileRowDecoder([createColumn('data', Types.BLOB)])
    )
    expect(blobRow.data).toEqual(rawBytes)

    const binRow = decodeTextRow(payload, [
      { ...createColumn('bin', Types.VAR_STRING), charsetNr: 63 }
    ])
    expect(binRow.bin).toEqual(rawBytes)
  })

  it('returns Buffer for binary columns in binary protocol', () => {
    const payload = Buffer.concat([
      Buffer.from([0x00, 0x00, rawBytes.length]),
      rawBytes
    ])
    const row = decodeBinaryRow(payload, [createColumn('data', Types.BLOB)])
    expect(row.data).toEqual(rawBytes)

    const bitRow = decodeBinaryRow(payload, [createColumn('bits', Types.BIT)])
    expect(bitRow.bits).toEqual(rawBytes)
  })
})

describe('row shapes (B17 regression)', () => {
  it('keeps a __proto__ column as an own property', () => {
    const row = decodeTextRow(encodeTextValue('x'), [
      createColumn('__proto__', Types.VAR_STRING)
    ])
    expect(Object.prototype.hasOwnProperty.call(row, '__proto__')).toBe(true)
    expect(row['__proto__']).toBe('x')
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
  })

  it('returns array rows when rowsAsArray is enabled', () => {
    const payload = Buffer.concat([
      encodeTextValue('1'),
      encodeTextValue('two')
    ])
    const columns = [
      createColumn('id', Types.LONG),
      createColumn('name', Types.VAR_STRING)
    ]
    const row = decodeTextRow(payload, columns, {}, undefined, {
      rowsAsArray: true
    })
    expect([...(row as unknown as unknown[])]).toEqual([1, 'two'])

    const compiled = compileRowDecoder(columns, {}, { rowsAsArray: true })
    expect([...(decodeCompiledRow(payload, compiled) as unknown as unknown[])]).toEqual([1, 'two'])
  })
})

describe('bigint modes, float and datetime truncation (B7/B8/B9)', () => {
  it('applies one bigintMode rule in both protocols', () => {
    const col = [createColumn('big', Types.LONGLONG)]
    const textRow = decodeTextRow(encodeTextValue('42'), col, {}, undefined, {
      bigintMode: 'bigint'
    })
    expect(textRow.big).toBe(42n)
    const binaryPayload = Buffer.concat([
      Buffer.from([0x00, 0x00]),
      (() => {
        const b = Buffer.alloc(8)
        b.writeBigInt64LE(42n)
        return b
      })()
    ])
    expect(decodeBinaryRow(binaryPayload, col).big).toBe(42)
    expect(
      decodeBinaryRow(binaryPayload, col, {}, { bigintMode: 'bigint' }).big
    ).toBe(42n)
    expect(
      decodeBinaryRow(binaryPayload, col, {}, { bigintMode: 'number' }).big
    ).toBe(42)
  })

  it('shortens binary FLOAT like the text protocol', () => {
    const payload = Buffer.concat([
      Buffer.from([0x00, 0x00]),
      (() => {
        const b = Buffer.alloc(4)
        b.writeFloatLE(1.1)
        return b
      })()
    ])
    expect(decodeBinaryRow(payload, [createColumn('f', Types.FLOAT)]).f).toBe(
      1.1
    )
  })

  it('truncates fractional seconds instead of rounding (text protocol)', () => {
    const row = decodeTextRow(encodeTextValue('2024-01-01 10:00:00.999999'), [
      createColumn('ts', Types.DATETIME)
    ])
    expect((row.ts as Date).getSeconds()).toBe(0)
    expect((row.ts as Date).getMilliseconds()).toBe(999)
  })

  it('supports dateStrings and timezone options', () => {
    const col = [createColumn('ts', Types.DATETIME)]
    const asString = decodeTextRow(
      encodeTextValue('2024-01-01 10:00:00.999999'),
      col,
      {},
      undefined,
      { dateStrings: true }
    )
    expect(asString.ts).toBe('2024-01-01 10:00:00.999999')

    const utc = decodeTextRow(
      encodeTextValue('2024-01-01 12:00:00'),
      col,
      {},
      undefined,
      { timezone: '+02:00' }
    ) as { ts: Date }
    expect(utc.ts.toISOString()).toBe('2024-01-01T10:00:00.000Z')
  })
})

describe('additional decoder branches', () => {
  it('decodes remaining binary types through readBinaryValue', () => {
    const col = (type: number, flags = 0) => ({
      ...createColumn('x', type),
      flags
    })
    expect(readBinaryValue(Buffer.from([0x34, 0x12]), 0, col(Types.SHORT)).value).toBe(0x1234)
    expect(readBinaryValue(Buffer.from([0x34, 0x12]), 0, col(Types.YEAR)).value).toBe(0x1234)
    expect(readBinaryValue(Buffer.from([0xff, 0xff, 0xff, 0x7f]), 0, col(Types.INT24)).value).toBe(0x7fffffff)
    const dbl = Buffer.alloc(8)
    dbl.writeDoubleLE(2.5)
    expect(readBinaryValue(dbl, 0, col(Types.DOUBLE)).value).toBe(2.5)
    const inf = Buffer.alloc(4)
    inf.writeFloatLE(Infinity)
    expect(readBinaryValue(inf, 0, col(Types.FLOAT)).value).toBe(Infinity)
    expect(readBinaryValue(Buffer.alloc(4), 0, col(Types.FLOAT)).value).toBe(0)
    expect(readBinaryValue(Buffer.from([0]), 0, col(Types.DATETIME)).value).toBeNull()
  })

  it('formats binary datetimes as strings and applies timezone', () => {
    const dt = Buffer.alloc(12)
    dt[0] = 11
    dt.writeUInt16LE(2024, 1)
    dt[3] = 1
    dt[4] = 2
    dt[5] = 3
    dt[6] = 4
    dt[7] = 5
    dt.writeUInt32LE(123456, 8)
    const payload = Buffer.concat([Buffer.from([0x00, 0x00]), dt])
    const cols = [createColumn('ts', Types.DATETIME)]
    expect(decodeBinaryRow(payload, cols, {}, { dateStrings: true }).ts).toBe(
      '2024-01-02 03:04:05.123456'
    )
    const zoned = decodeBinaryRow(payload, cols, {}, { timezone: '+01:00' }).ts as Date
    expect(zoned.toISOString()).toBe('2024-01-02T02:04:05.123Z')

    const dateOnly = Buffer.from([4, 0xE8, 0x07, 1, 2])
    const datePayload = Buffer.concat([Buffer.from([0x00, 0x00]), dateOnly])
    expect(
      decodeBinaryRow(datePayload, [createColumn('d', Types.DATE)], {}, {
        dateStrings: true
      }).d
    ).toBe('2024-01-02')
  })

  it('covers compiled bigint/dateStrings readers and text date timezone', () => {
    const big = compileRowDecoder([createColumn('b', Types.LONGLONG)], {}, {
      bigintMode: 'bigint'
    })
    expect(decodeCompiledRow(encodeTextValue('42'), big).b).toBe(42n)
    const dates = compileRowDecoder([createColumn('d', Types.DATETIME)], {}, {
      dateStrings: true
    })
    expect(decodeCompiledRow(encodeTextValue('2024-01-01 01:02:03'), dates).d).toBe(
      '2024-01-01 01:02:03'
    )
    const zoned = decodeTextRow(encodeTextValue('2024-01-01'), [
      createColumn('d', Types.DATE)
    ], {}, undefined, { timezone: '+02:00' }).d as Date
    expect(zoned.toISOString()).toBe('2023-12-31T22:00:00.000Z')
  })

  it('returns a single zero byte for empty caching_sha2 passwords', () => {
    expect(encryptCachingSha2Password('', Buffer.alloc(20), 'unused')).toEqual(
      Buffer.from([0])
    )
  })
})

describe('more decoder branches', () => {
  it('decodes unsigned bigint, compiled double/time and array binary rows', () => {
    const unsigned = { ...createColumn('u', Types.LONGLONG), flags: FieldFlags.UNSIGNED }
    const buf = Buffer.alloc(8)
    buf.writeBigUInt64LE(18446744073709551615n)
    expect(readBinaryValue(buf, 0, unsigned).value).toBe(18446744073709551615n)

    const dbl = Buffer.alloc(8)
    dbl.writeDoubleLE(2.5)
    const dblPayload = Buffer.concat([Buffer.from([0x00, 0x00]), dbl])
    expect(decodeBinaryRow(dblPayload, [createColumn('d', Types.DOUBLE)]).d).toBe(2.5)

    const time = Buffer.alloc(13)
    time[0] = 12
    time[6] = 1
    time[7] = 2
    time[8] = 3
    const timePayload = Buffer.concat([Buffer.from([0x00, 0x00]), time])
    expect(decodeBinaryRow(timePayload, [createColumn('t', Types.TIME)]).t).toBe(
      '01:02:03'
    )

    const textPayload = Buffer.concat([Buffer.from([0x00, 0x00]), encodeTextValue('hi')])
    const arrRow = decodeBinaryRow(
      textPayload,
      [createColumn('s', Types.VAR_STRING)],
      {},
      { rowsAsArray: true }
    )
    expect([...(arrRow as unknown as unknown[])]).toEqual(['hi'])
  })

  it('reads big length-encoded ids in shorter encodings', () => {
    expect(
      decodeOK(Buffer.from([0x00, 0x01, 0xfc, 0x34, 0x12, 0x02, 0x00, 0x00, 0x00]))
        .lastInsertId
    ).toBe(0x1234)
    expect(
      decodeOK(
        Buffer.from([0x00, 0x01, 0xfd, 0x34, 0x12, 0x00, 0x02, 0x00, 0x00, 0x00])
      ).lastInsertId
    ).toBe(0x1234)
  })

  it('rejects unsupported timezones', () => {
    expect(() =>
      decodeTextRow(encodeTextValue('2024-01-01'), [createColumn('d', Types.DATE)], {}, undefined, {
        timezone: 'Nowhere'
      })).toThrow('Unsupported timezone')
  })

  it('covers remaining binary/text decoder branches', () => {
    // readBinaryValue: NULL, TINY unsigned, SHORT unsigned, LONG unsigned, LONGLONG signed, DATE/DATETIME/TIMESTAMP, TIME, binary
    expect(readBinaryValue(Buffer.alloc(0), 0, createColumn('n', Types.NULL)).value).toBeNull()
    expect(
      readBinaryValue(
        Buffer.from([200]),
        0,
        { ...createColumn('t', Types.TINY), flags: FieldFlags.UNSIGNED }
      ).value
    ).toBe(200)
    expect(
      readBinaryValue(
        Buffer.from([0x01, 0x02]),
        0,
        { ...createColumn('s', Types.SHORT), flags: FieldFlags.UNSIGNED }
      ).value
    ).toBe(0x0201)
    expect(
      readBinaryValue(
        Buffer.from([0x01, 0x00, 0x00, 0x00]),
        0,
        { ...createColumn('l', Types.LONG), flags: FieldFlags.UNSIGNED }
      ).value
    ).toBe(1)
    const dt11 = Buffer.from([11, 0xe8, 0x07, 1, 2, 3, 4, 5, 0x3f, 0x42, 0x0f, 0x00])
    expect(
      readBinaryValue(dt11, 0, createColumn('dt', Types.DATETIME), {}, {
        dateStrings: true
      }).value
    ).toBe('2024-01-02 03:04:05.999999')
    const dt4 = Buffer.from([4, 0xe8, 0x07, 1, 2])
    expect(
      readBinaryValue(dt4, 0, createColumn('d', Types.DATE), {}, {
        dateStrings: true
      }).value
    ).toBe('2024-01-02')
    const dt7 = Buffer.from([7, 0xe8, 0x07, 1, 2, 3, 4, 5])
    expect(
      readBinaryValue(dt7, 0, createColumn('dt', Types.DATETIME), {}, {
        timezone: '+02:00'
      }).value
    ).toBeInstanceOf(Date)
    expect(
      readBinaryValue(Buffer.from([0]), 0, createColumn('t', Types.TIME)).value
    ).toBe('00:00:00')
    expect(
      readBinaryValue(
        Buffer.concat([Buffer.from([4]), Buffer.from([0xff, 0x00, 0xfe, 0x80])]),
        0,
        createColumn('b', Types.BLOB)
      ).value
    ).toEqual(Buffer.from([0xff, 0x00, 0xfe, 0x80]))
    expect(
      decodeBinaryRow(
        Buffer.concat([Buffer.from([0x00, 0x00]), Buffer.from([0x01, 0x02])]),
        [{ ...createColumn('s', Types.SHORT), flags: FieldFlags.UNSIGNED }]
      ).s
    ).toBe(0x0201)
    expect(
      decodeBinaryRow(
        Buffer.concat([Buffer.from([0x00, 0x00]), Buffer.from([0x01, 0x00, 0x00, 0x00])]),
        [{ ...createColumn('l', Types.LONG), flags: FieldFlags.UNSIGNED }]
      ).l
    ).toBe(1)
    expect(
      decodeTextRow(
        encodeTextValue('2024-01-02 03:04:05'),
        [createColumn('dt', Types.DATETIME)],
        {},
        undefined,
        { timezone: '-03:00' }
      ).dt
    ).toBeInstanceOf(Date)
    expect(
      decodeTextRow(
        encodeTextValue('2024-01-02 03:04:05'),
        [createColumn('dt', Types.DATETIME)],
        {},
        undefined,
        { timezone: 'Z' }
      ).dt
    ).toBeInstanceOf(Date)
    expect(
      decodeTextRow(
        encodeTextValue('2024-01-02 03:04:05'),
        [createColumn('dt', Types.DATETIME)],
        {},
        undefined,
        { timezone: 'local' }
      ).dt
    ).toBeInstanceOf(Date)

    expect(
      decodeCompiledRow(
        Buffer.concat([Buffer.from([0xfb]), encodeTextValue('-42'), encodeTextValue('7')]),
        compileRowDecoder([
          createColumn('a', Types.LONG),
          createColumn('b', Types.LONG),
          createColumn('c', Types.LONG)
        ])
      )
    ).toEqual({ a: null, b: -42, c: 7 })

    const binProto = decodeBinaryRow(
      Buffer.concat([Buffer.from([0x00, 0x00]), Buffer.from([5, 0, 0, 0])]),
      [createColumn('__proto__', Types.LONG)]
    )
    expect(Object.prototype.hasOwnProperty.call(binProto, '__proto__')).toBe(true)
    expect(binProto['__proto__']).toBe(5)

    const binNull = decodeBinaryRow(Buffer.from([0x00]), [
      createColumn('n', Types.NULL)
    ])
    expect(binNull.n).toBeNull()

    const binDt = decodeBinaryRow(
      Buffer.concat([Buffer.from([0x00, 0x00]), Buffer.from([4, 0xe8, 0x07, 1, 2])]),
      [createColumn('d', Types.DATE)]
    )
    expect(binDt.d).toBeInstanceOf(Date)

    expect(
      decodeCompiledRow(
        Buffer.from([0xfc, 0x02, 0x00, 0x34, 0x32]),
        compileRowDecoder([createColumn('x', Types.LONG)])
      ).x
    ).toBe(42)

    expect(
      decodeCompiledRow(
        Buffer.from([0xff]),
        compileRowDecoder([createColumn('x', Types.LONG)])
      ).x
    ).toBeNull()

    expect(
      decodeBinaryRow(
        Buffer.from([0x00, 0x00, 0x00]),
        [createColumn('d', Types.DATE)]
      ).d
    ).toBeNull()

    expect(
      decodeBinaryRow(
        Buffer.concat([Buffer.from([0x00, 0x00]), Buffer.from([12, 1, 0, 0, 0, 0, 1, 2, 3, 0, 0, 0, 0])]),
        [createColumn('t', Types.TIME)]
      ).t
    ).toBe('-01:02:03')

    expect(
      decodeCompiledRow(
        Buffer.from([0x00]),
        compileRowDecoder([createColumn('empty', Types.LONG)])
      ).empty
    ).toBe(0)

    expect(
      decodeBinaryRow(
        Buffer.concat([
          Buffer.from([0x00, 0x00]),
          Buffer.from([200]),
          Buffer.from([0x01, 0x02]),
          Buffer.from([0x01, 0x00, 0x00, 0x00]),
          Buffer.from([0xff, 0xff, 0xff, 0xff])
        ]),
        [
          { ...createColumn('tu', Types.TINY), flags: FieldFlags.UNSIGNED },
          { ...createColumn('su', Types.SHORT), flags: FieldFlags.UNSIGNED },
          { ...createColumn('lu', Types.LONG), flags: FieldFlags.UNSIGNED },
          createColumn('ls', Types.LONG)
        ]
      )
    ).toEqual({ tu: 200, su: 0x0201, lu: 1, ls: -1 })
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

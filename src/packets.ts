import { readLengthEncodedInt, readLengthEncodedString } from './buffer'
import { MySQLError } from './error'
import { Types, FieldFlags } from './constants'

export interface OkPacket {
  affectedRows: number
  lastInsertId: number
  statusFlags: number
  warnings: number
  message: string
}

export interface ColumnInfo {
  name: string
  nameAlias: string
  table: string
  tableAlias: string
  schema: string
  catalog: string
  columnType: number
  columnLength: number
  charsetNr: number
  flags: number
  decimals: number
}

export type MysqlTypeParser = (raw: string, column: ColumnInfo) => unknown

export interface MysqlTypeParsers {
  decimal?: MysqlTypeParser
  newdecimal?: MysqlTypeParser
}

/* istanbul ignore next */
export function decodeOK(payload: Buffer): OkPacket {
  let offset = 1

  const { value: affectedRows, bytesRead: ar } = readLengthEncodedInt(
    payload,
    offset
  )
  offset += ar
  const { value: lastInsertId, bytesRead: li } = readLengthEncodedInt(
    payload,
    offset
  )
  offset += li

  const statusFlags = payload.readUInt16LE(offset)
  offset += 2
  const warnings = payload.readUInt16LE(offset)
  offset += 2
  const message = payload.toString('utf8', offset)

  return {
    affectedRows: (affectedRows ?? 0) as number,
    lastInsertId: (lastInsertId ?? 0) as number,
    statusFlags,
    warnings,
    message
  }
}

export function decodeERR(payload: Buffer): MySQLError {
  let offset = 1
  const code = payload.readUInt16LE(offset)
  offset += 2

  let sqlState = ''
  if (payload[offset] === 0x23) {
    sqlState = payload.toString('ascii', offset + 1, offset + 6)
    offset += 6
  }

  const message = payload.toString('utf8', offset)
  return new MySQLError(code, sqlState, message)
}

export function decodeColumnDefinition(payload: Buffer): ColumnInfo {
  let offset = 0

  const catalog = readLengthEncodedString(payload, offset)
  offset += catalog.bytesRead
  const schema = readLengthEncodedString(payload, offset)
  offset += schema.bytesRead
  const tableAlias = readLengthEncodedString(payload, offset)
  offset += tableAlias.bytesRead
  const table = readLengthEncodedString(payload, offset)
  offset += table.bytesRead
  const nameAlias = readLengthEncodedString(payload, offset)
  offset += nameAlias.bytesRead
  const name = readLengthEncodedString(payload, offset)
  offset += name.bytesRead

  offset += 1
  const charsetNr = payload.readUInt16LE(offset)
  offset += 2
  const columnLength = payload.readUInt32LE(offset)
  offset += 4
  const columnType = payload[offset]
  offset += 1
  const flags = payload.readUInt16LE(offset)
  offset += 2
  const decimals = payload[offset]

  return {
    catalog: catalog.value ?? '',
    schema: schema.value ?? '',
    table: table.value ?? '',
    tableAlias: tableAlias.value ?? '',
    name: name.value ?? '',
    nameAlias: nameAlias.value ?? '',
    charsetNr,
    columnLength,
    columnType,
    flags,
    decimals
  }
}

type Row = Record<string, unknown>

function getColumnKey(column: ColumnInfo): string {
  return column.nameAlias || column.name
}

/* istanbul ignore next */
export function decodeTextRow(
  payload: Buffer,
  columns: ColumnInfo[],
  typeParsers: MysqlTypeParsers = {}
): Row {
  const row: Row = {}
  let offset = 0

  for (const col of columns) {
    const key = getColumnKey(col)

    if (payload[offset] === 0xfb) {
      row[key] = null
      offset += 1
    } else {
      const { value, bytesRead } = readLengthEncodedString(payload, offset)
      offset += bytesRead
      row[key] = castTextValue(value, col, typeParsers)
    }
  }

  return row
}

/* istanbul ignore next */
function getTypeParser(
  col: ColumnInfo,
  typeParsers: MysqlTypeParsers
): MysqlTypeParser | undefined {
  switch (col.columnType) {
    case Types.DECIMAL:
      return typeParsers.decimal
    case Types.NEWDECIMAL:
      return typeParsers.newdecimal
    default:
      return undefined
  }
}

/* istanbul ignore next */
function castTextValue(
  raw: string | null,
  col: ColumnInfo,
  typeParsers: MysqlTypeParsers = {}
): unknown {
  if (raw === null) return null

  const customParser = getTypeParser(col, typeParsers)
  if (customParser) return customParser(raw, col)

  const t = col.columnType

  if (
    t === Types.TINY ||
    t === Types.SHORT ||
    t === Types.LONG ||
    t === Types.INT24 ||
    t === Types.YEAR
  ) {
    return parseInt(raw, 10)
  }

  if (t === Types.LONGLONG) {
    const n = BigInt(raw)
    return n >= BigInt(Number.MIN_SAFE_INTEGER) &&
      n <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(n)
      : n
  }

  if (t === Types.FLOAT || t === Types.DOUBLE) {
    return parseFloat(raw)
  }

  if (t === Types.DECIMAL || t === Types.NEWDECIMAL) {
    return raw
  }

  if (t === Types.JSON) {
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }

  if (t === Types.DATE || t === Types.DATETIME || t === Types.TIMESTAMP) {
    if (!raw || raw.startsWith('0000')) return null
    return parseMysqlDate(raw)
  }

  return raw
}

interface BinaryValueResult {
  value: unknown
  bytesRead: number
}

/* istanbul ignore next */
function parseMysqlDate(raw: string): Date {
  const [datePart, timePart = '00:00:00'] = raw.includes(' ')
    ? raw.split(' ')
    : [raw, '00:00:00']
  const [year, month, day] = datePart.split('-').map(Number)
  const [hours = 0, minutes = 0, secondsWithFraction = '0'] =
    timePart.split(':')
  const [secondsPart, fraction = '0'] = secondsWithFraction.split('.')
  const milliseconds = Number(fraction.padEnd(3, '0').slice(0, 3))

  return new Date(
    year,
    month - 1,
    day,
    Number(hours),
    Number(minutes),
    Number(secondsPart),
    milliseconds
  )
}

function readBinaryDateTime(buf: Buffer, offset: number): BinaryValueResult {
  const length = buf.readUInt8(offset)

  if (length === 0) return { value: null, bytesRead: 1 }

  const year = buf.readUInt16LE(offset + 1)
  const month = buf.readUInt8(offset + 3)
  const day = buf.readUInt8(offset + 4)
  const hours = length >= 7 ? buf.readUInt8(offset + 5) : 0
  const minutes = length >= 7 ? buf.readUInt8(offset + 6) : 0
  const seconds = length >= 7 ? buf.readUInt8(offset + 7) : 0
  const milliseconds =
    length === 11 ? Math.floor(buf.readUInt32LE(offset + 8) / 1000) : 0

  return {
    value: new Date(
      year,
      month - 1,
      day,
      hours,
      minutes,
      seconds,
      milliseconds
    ),
    bytesRead: length + 1
  }
}

function readBinaryTime(buf: Buffer, offset: number): BinaryValueResult {
  const length = buf.readUInt8(offset)

  if (length === 0) return { value: '00:00:00', bytesRead: 1 }

  const negative = buf.readUInt8(offset + 1) === 1
  const days = buf.readUInt32LE(offset + 2)
  const hours = buf.readUInt8(offset + 6) + days * 24
  const minutes = buf.readUInt8(offset + 7)
  const seconds = buf.readUInt8(offset + 8)
  const micros = length === 12 ? buf.readUInt32LE(offset + 9) : 0
  const fraction = micros > 0 ? `.${String(micros).padStart(6, '0')}` : ''

  return {
    value: `${negative ? '-' : ''}${String(hours).padStart(2, '0')}:${String(
      minutes
    ).padStart(2, '0')}:${String(seconds).padStart(2, '0')}${fraction}`,
    bytesRead: length + 1
  }
}

export function decodeBinaryRow(
  payload: Buffer,
  columns: ColumnInfo[],
  typeParsers: MysqlTypeParsers = {}
): Row {
  const row: Row = {}
  let offset = 1

  const nullBitmapSize = Math.ceil((columns.length + 2) / 8)
  const nullBitmap = payload.subarray(offset, offset + nullBitmapSize)
  offset += nullBitmapSize

  for (let i = 0; i < columns.length; i++) {
    const key = getColumnKey(columns[i])

    const byteIndex = Math.floor((i + 2) / 8)
    const bitIndex = (i + 2) % 8

    if (nullBitmap[byteIndex] & (1 << bitIndex)) {
      row[key] = null
      continue
    }

    const { value, bytesRead } = readBinaryValue(
      payload,
      offset,
      columns[i],
      typeParsers
    )
    row[key] = value
    offset += bytesRead
  }

  return row
}

/* istanbul ignore next */
function readBinaryValue(
  buf: Buffer,
  offset: number,
  col: ColumnInfo,
  typeParsers: MysqlTypeParsers = {}
): BinaryValueResult {
  const t = col.columnType

  if (t === Types.NULL) return { value: null, bytesRead: 0 }

  if (t === Types.TINY) {
    const v =
      col.flags & FieldFlags.UNSIGNED
        ? buf.readUInt8(offset)
        : buf.readInt8(offset)
    return { value: v, bytesRead: 1 }
  }

  if (t === Types.SHORT || t === Types.YEAR) {
    const v =
      col.flags & FieldFlags.UNSIGNED
        ? buf.readUInt16LE(offset)
        : buf.readInt16LE(offset)
    return { value: v, bytesRead: 2 }
  }

  if (t === Types.LONG || t === Types.INT24) {
    const v =
      col.flags & FieldFlags.UNSIGNED
        ? buf.readUInt32LE(offset)
        : buf.readInt32LE(offset)
    return { value: v, bytesRead: 4 }
  }

  if (t === Types.LONGLONG) {
    const v =
      col.flags & FieldFlags.UNSIGNED
        ? buf.readBigUInt64LE(offset)
        : buf.readBigInt64LE(offset)
    return { value: v, bytesRead: 8 }
  }

  if (t === Types.FLOAT) return { value: buf.readFloatLE(offset), bytesRead: 4 }
  if (t === Types.DOUBLE)
    return { value: buf.readDoubleLE(offset), bytesRead: 8 }

  if (t === Types.DATE || t === Types.DATETIME || t === Types.TIMESTAMP) {
    return readBinaryDateTime(buf, offset)
  }

  if (t === Types.TIME) {
    return readBinaryTime(buf, offset)
  }

  const { value: len, bytesRead: lb } = readLengthEncodedInt(buf, offset)
  const rawLen = (len ?? 0) as number
  const raw = buf.toString('utf8', offset + lb, offset + lb + rawLen)
  return {
    value: castTextValue(raw, col, typeParsers),
    bytesRead: lb + rawLen
  }
}

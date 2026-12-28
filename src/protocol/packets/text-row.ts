import { readLengthEncodedInt, readLengthEncodedString } from '../buffer-reader'
import { Types } from '../../utils/constants'
import type { ColumnInfo, MysqlTypeParsers, MysqlTypeParser } from '../../types'

type Row = Record<string, unknown>

const BINARY_COLUMN_TYPES = new Set<number>([
  Types.BIT,
  Types.TINY_BLOB,
  Types.MEDIUM_BLOB,
  Types.LONG_BLOB,
  Types.BLOB,
  Types.GEOMETRY
])

/** Binary columns (charset 63 or blob/bit/geometry types) must never be
 * decoded as UTF-8 text; their raw bytes are returned as Buffer. */
export function isBinaryColumn(col: ColumnInfo): boolean {
  return col.charsetNr === 63 || BINARY_COLUMN_TYPES.has(col.columnType)
}

export function readLengthEncodedBytes(
  payload: Buffer,
  offset: number
): { value: Buffer | null, bytesRead: number } {
  const { value: len, bytesRead } = readLengthEncodedInt(payload, offset)
  if (len === null) return { value: null, bytesRead }
  return {
    value: Buffer.from(payload.subarray(offset + bytesRead, offset + bytesRead + len)),
    bytesRead: bytesRead + len
  }
}

export function getColumnKey(column: ColumnInfo): string {
  return column.nameAlias || column.name
}

export function precomputeColumnKeys(columns: ColumnInfo[]): string[] {
  return columns.map(getColumnKey)
}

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

function parseMysqlDate(raw: string): Date {
  const [datePart, timePart] = raw.split(' ')
  const [year, month, day] = datePart.split('-').map(Number)
  if (!timePart) return new Date(year, month - 1, day, 0, 0, 0, 0)

  const timeParts = timePart.split(':')
  const hours = Number(timeParts[0])
  const minutes = Number(timeParts[1] ?? 0)
  const sec = Number(timeParts[2] ?? 0)
  const seconds = Math.floor(sec)
  const milliseconds = Math.round((sec - seconds) * 1000)

  return new Date(
    year,
    month - 1,
    day,
    hours,
    minutes,
    seconds,
    milliseconds
  )
}

export function castTextValue(
  raw: string | null,
  col: ColumnInfo,
  typeParsers: MysqlTypeParsers = {}
): unknown {
  if (raw === null) return null

  const customParser = getTypeParser(col, typeParsers)
  if (customParser) return customParser(raw, col)

  const t = col.columnType

  if (
    t === Types.TINY
    || t === Types.SHORT
    || t === Types.LONG
    || t === Types.INT24
    || t === Types.YEAR
  ) {
    return parseInt(raw, 10)
  }

  if (t === Types.LONGLONG) {
    const n = BigInt(raw)
    return n >= BigInt(Number.MIN_SAFE_INTEGER)
      && n <= BigInt(Number.MAX_SAFE_INTEGER)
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
    }
    catch {
      return raw
    }
  }

  if (t === Types.DATE || t === Types.DATETIME || t === Types.TIMESTAMP) {
    if (!raw || raw.startsWith('0000')) return null
    return parseMysqlDate(raw)
  }

  return raw
}

export function decodeTextRow(
  payload: Buffer,
  columns: ColumnInfo[],
  typeParsers: MysqlTypeParsers = {},
  columnKeys?: string[]
): Row {
  const row: Row = {}
  let offset = 0
  const keys = columnKeys ?? precomputeColumnKeys(columns)

  for (let i = 0; i < columns.length; i++) {
    const key = keys[i]
    const col = columns[i]

    if (payload[offset] === 0xfb) {
      row[key] = null
      offset += 1
    }
    else if (isBinaryColumn(col)) {
      const { value, bytesRead } = readLengthEncodedBytes(payload, offset)
      offset += bytesRead
      row[key] = value
    }
    else {
      const { value, bytesRead } = readLengthEncodedString(payload, offset)
      offset += bytesRead
      row[key] = castTextValue(value, col, typeParsers)
    }
  }

  return row
}

// ─── Compiled row decoder ───────────────────────────────────────────────────
// Per-column cell readers are compiled once per resultset instead of
// re-dispatching the type cascade for every cell. Readers assign directly
// into the row object and return the next offset — zero intermediate
// allocations in the hot loop.

export type CellReader = (
  row: Row,
  payload: Buffer,
  offset: number
) => number

export interface CompiledRowDecoder {
  keys: string[]
  readers: CellReader[]
}

function readTextCell(
  payload: Buffer,
  offset: number
): { value: string | null, next: number } {
  const len = payload[offset]
  if (len === 0xfb) {
    return { value: null, next: offset + 1 }
  }
  if (len < 0xfb) {
    return { value: payload.toString('utf8', offset + 1, offset + 1 + len), next: offset + 1 + len }
  }
  if (len === 0xfc) {
    const end = payload.readUInt16LE(offset + 1)
    return { value: payload.toString('utf8', offset + 3, offset + 3 + end), next: offset + 3 + end }
  }
  if (len === 0xfd) {
    const b0 = payload[offset + 1]
    const b1 = payload[offset + 2]
    const b2 = payload[offset + 3]
    const size = b0 | (b1 << 8) | (b2 << 16)
    return { value: payload.toString('utf8', offset + 4, offset + 4 + size), next: offset + 4 + size }
  }
  if (len === 0xfe) {
    const big = payload.readBigUInt64LE(offset + 1)
    const size = Number(big)
    return { value: payload.toString('utf8', offset + 9, offset + 9 + size), next: offset + 9 + size }
  }

  // Remaining marker byte: treat as NULL, mirroring the legacy decoder.
  return { value: null, next: offset + 1 }
}

function readTextCellBytes(
  payload: Buffer,
  offset: number
): { value: Buffer | null, next: number } {
  const { value, bytesRead } = readLengthEncodedBytes(payload, offset)
  return { value, next: offset + bytesRead }
}

function compileCellReader(
  col: ColumnInfo,
  typeParsers: MysqlTypeParsers,
  key: string
): CellReader {
  if (isBinaryColumn(col)) {
    return (row, payload, offset) => {
      if (payload[offset] === 0xfb) {
        row[key] = null
        return offset + 1
      }
      const cell = readTextCellBytes(payload, offset)
      row[key] = cell.value
      return cell.next
    }
  }

  const customParser = getTypeParser(col, typeParsers)
  if (customParser) {
    return (row, payload, offset) => {
      const cell = readTextCell(payload, offset)
      row[key] = cell.value === null ? null : customParser(cell.value, col)
      return cell.next
    }
  }

  const t = col.columnType

  if (
    t === Types.TINY
    || t === Types.SHORT
    || t === Types.LONG
    || t === Types.INT24
    || t === Types.YEAR
  ) {
    return (row, payload, offset) => {
      const cell = readTextCell(payload, offset)
      row[key] = cell.value === null ? null : parseInt(cell.value, 10)
      return cell.next
    }
  }

  if (t === Types.LONGLONG) {
    // Fast path: <=15 digits always fits Number.MAX_SAFE_INTEGER, skipping
    // the BigInt allocation entirely. Fallback preserves exact precision.
    return (row, payload, offset) => {
      const cell = readTextCell(payload, offset)
      const raw: string | null = cell.value
      row[key]
        = raw === null
          ? null
          : raw.length <= 15
            ? Number(raw)
            : castLONGLONGSlow(raw)
      return cell.next
    }
  }

  if (t === Types.FLOAT || t === Types.DOUBLE) {
    return (row, payload, offset) => {
      const cell = readTextCell(payload, offset)
      row[key] = cell.value === null ? null : parseFloat(cell.value)
      return cell.next
    }
  }

  if (t === Types.DECIMAL || t === Types.NEWDECIMAL) {
    return (row, payload, offset) => {
      const cell = readTextCell(payload, offset)
      row[key] = cell.value
      return cell.next
    }
  }

  if (t === Types.JSON) {
    return (row, payload, offset) => {
      const cell = readTextCell(payload, offset)
      try {
        row[key] = cell.value === null ? null : JSON.parse(cell.value)
      }
      catch {
        row[key] = cell.value
      }
      return cell.next
    }
  }

  if (t === Types.DATE || t === Types.DATETIME || t === Types.TIMESTAMP) {
    return (row, payload, offset) => {
      const cell = readTextCell(payload, offset)
      row[key] = cell.value === null || !cell.value || cell.value.startsWith('0000')
        ? null
        : parseMysqlDate(cell.value)
      return cell.next
    }
  }

  // VAR_STRING / VARCHAR / STRING / BLOB family and unknown types: raw text.
  return (row, payload, offset) => {
    if (payload[offset] === 0xfb) {
      row[key] = null
      return offset + 1
    }
    const cell = readTextCell(payload, offset)
    row[key] = cell.value
    return cell.next
  }
}

function castLONGLONGSlow(raw: string): bigint | number {
  const n = BigInt(raw)
  return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(n)
    : n
}

export function compileRowDecoder(
  columns: ColumnInfo[],
  typeParsers: MysqlTypeParsers = {}
): CompiledRowDecoder {
  const keys = precomputeColumnKeys(columns)
  const readers = columns.map((col, i) =>
    compileCellReader(col, typeParsers, keys[i]))
  return { keys, readers }
}

export function decodeCompiledRow(
  payload: Buffer,
  decoder: CompiledRowDecoder
): Row {
  const row: Row = {}
  let offset = 0
  const { readers } = decoder
  for (let i = 0; i < readers.length; i++) {
    offset = readers[i](row, payload, offset)
  }
  return row
}

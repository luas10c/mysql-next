import { readLengthEncodedInt, readLengthEncodedString } from '../buffer-reader'
import { Types } from '../../utils/constants'
import type {
  BigIntMode,
  ColumnInfo,
  MysqlTypeParsers,
  MysqlTypeParser
} from '../../types'

export interface DecodeOptions {
  bigintMode?: BigIntMode
  dateStrings?: boolean
  timezone?: string
  rowsAsArray?: boolean
}

export function setRowCell(
  row: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (key === '__proto__') {
    Object.defineProperty(row, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true
    })
    return
  }
  row[key] = value
}

export function castBigIntValue(value: bigint, mode: BigIntMode = 'safe'): number | bigint {
  if (mode === 'bigint') return value
  if (mode === 'number') return Number(value)
  return value >= BigInt(Number.MIN_SAFE_INTEGER)
    && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value
}

export function parseTimezoneOffset(timezone?: string): number | null {
  if (timezone === undefined || timezone === 'local') return null
  if (timezone === 'UTC' || timezone === 'Z') return 0
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(timezone)
  if (!match) throw new Error(`Unsupported timezone: ${timezone}`)
  const minutes = Number(match[2]) * 60 + Number(match[3])
  return match[1] === '-' ? -minutes : minutes
}

type Row = Record<string, unknown>

const BINARY_COLUMN_TYPES = new Set<number>([
  Types.BIT,
  Types.TINY_BLOB,
  Types.MEDIUM_BLOB,
  Types.LONG_BLOB,
  Types.BLOB,
  Types.GEOMETRY
])

const STRING_COLUMN_TYPES = new Set<number>([
  Types.STRING,
  Types.VAR_STRING,
  Types.VARCHAR
])

export function isBinaryColumn(col: ColumnInfo): boolean {
  if (BINARY_COLUMN_TYPES.has(col.columnType)) return true
  return col.charsetNr === 63 && STRING_COLUMN_TYPES.has(col.columnType)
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

function parseMysqlDate(raw: string, timezone?: string): Date {
  const [datePart, timePart] = raw.split(' ')
  const [year, month, day] = datePart.split('-').map(Number)
  const offset = parseTimezoneOffset(timezone)

  if (!timePart) {
    if (offset === null) return new Date(year, month - 1, day, 0, 0, 0, 0)
    return new Date(
      Date.UTC(year, month - 1, day, 0, 0, 0, 0) - offset * 60_000
    )
  }

  const timeParts = timePart.split(':')
  const hours = Number(timeParts[0])
  const minutes = Number(timeParts[1] ?? 0)
  const sec = Number(timeParts[2] ?? 0)
  const seconds = Math.floor(sec)
  const milliseconds = Math.floor((sec - seconds) * 1000)

  if (offset === null) {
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
  return new Date(
    Date.UTC(
      year,
      month - 1,
      day,
      hours,
      minutes,
      seconds,
      milliseconds
    )
    - offset * 60_000
  )
}

export function castTextValue(
  raw: string | null,
  col: ColumnInfo,
  typeParsers: MysqlTypeParsers = {},
  decodeOptions: DecodeOptions = {}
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
    return castBigIntValue(BigInt(raw), decodeOptions.bigintMode)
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
    if (decodeOptions.dateStrings) return raw
    return parseMysqlDate(raw, decodeOptions.timezone)
  }

  return raw
}

export function decodeTextRow(
  payload: Buffer,
  columns: ColumnInfo[],
  typeParsers: MysqlTypeParsers = {},
  columnKeys?: string[],
  decodeOptions: DecodeOptions = {}
): Row {
  const row: Row = decodeOptions.rowsAsArray ? ([] as unknown as Row) : {}
  let offset = 0
  const keys = columnKeys ?? precomputeColumnKeys(columns)

  for (let i = 0; i < columns.length; i++) {
    const key = decodeOptions.rowsAsArray ? String(i) : keys[i]
    const col = columns[i]

    if (payload[offset] === 0xfb) {
      setRowCell(row, key, null)
      offset += 1
    }
    else if (isBinaryColumn(col)) {
      const { value, bytesRead } = readLengthEncodedBytes(payload, offset)
      offset += bytesRead
      setRowCell(row, key, value)
    }
    else {
      const { value, bytesRead } = readLengthEncodedString(payload, offset)
      offset += bytesRead
      setRowCell(row, key, castTextValue(value, col, typeParsers, decodeOptions))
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
  rowsAsArray?: boolean
  hasProtoKey?: boolean
}

// Reusable scratch returned by readTextCell: callers consume it
// synchronously before the next call, avoiding one allocation per cell.
const cellScratch: { value: string | null, next: number } = {
  value: null,
  next: 0
}

function readTextCell(
  payload: Buffer,
  offset: number
): { value: string | null, next: number } {
  const len = payload[offset]
  if (len === 0xfb) {
    cellScratch.value = null
    cellScratch.next = offset + 1
    return cellScratch
  }
  if (len < 0xfb) {
    cellScratch.value = payload.toString('utf8', offset + 1, offset + 1 + len)
    cellScratch.next = offset + 1 + len
    return cellScratch
  }
  if (len === 0xfc) {
    const end = payload.readUInt16LE(offset + 1)
    cellScratch.value = payload.toString('utf8', offset + 3, offset + 3 + end)
    cellScratch.next = offset + 3 + end
    return cellScratch
  }
  if (len === 0xfd) {
    const b0 = payload[offset + 1]
    const b1 = payload[offset + 2]
    const b2 = payload[offset + 3]
    const size = b0 | (b1 << 8) | (b2 << 16)
    cellScratch.value = payload.toString('utf8', offset + 4, offset + 4 + size)
    cellScratch.next = offset + 4 + size
    return cellScratch
  }
  if (len === 0xfe) {
    const big = payload.readBigUInt64LE(offset + 1)
    const size = Number(big)
    cellScratch.value = payload.toString('utf8', offset + 9, offset + 9 + size)
    cellScratch.next = offset + 9 + size
    return cellScratch
  }

  // Remaining marker byte: treat as NULL, mirroring the legacy decoder.
  cellScratch.value = null
  cellScratch.next = offset + 1
  return cellScratch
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
  key: string,
  decodeOptions: DecodeOptions = {}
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
      const len = payload[offset]
      if (len === 0xfb) {
        row[key] = null
        return offset + 1
      }
      if (len < 0xfb) {
        let i = offset + 1
        const end = i + len
        let negative = false
        if (i < end && payload[i] === 45) {
          negative = true
          i++
        }
        let n = 0
        while (i < end) {
          n = n * 10 + (payload[i++] - 48)
        }
        row[key] = negative ? -n : n
        return end
      }
      const cell = readTextCell(payload, offset)
      row[key] = cell.value === null ? null : parseInt(cell.value, 10)
      return cell.next
    }
  }

  if (t === Types.LONGLONG) {
    const mode = decodeOptions.bigintMode ?? 'safe'
    if (mode === 'bigint') {
      return (row, payload, offset) => {
        const cell = readTextCell(payload, offset)
        row[key] = cell.value === null ? null : BigInt(cell.value)
        return cell.next
      }
    }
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
            : castLONGLONGSlow(raw, mode)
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
    if (decodeOptions.dateStrings) {
      return (row, payload, offset) => {
        const cell = readTextCell(payload, offset)
        row[key] = cell.value === null || !cell.value || cell.value.startsWith('0000')
          ? null
          : cell.value
        return cell.next
      }
    }
    return (row, payload, offset) => {
      const cell = readTextCell(payload, offset)
      row[key] = cell.value === null || !cell.value || cell.value.startsWith('0000')
        ? null
        : parseMysqlDate(cell.value, decodeOptions.timezone)
      return cell.next
    }
  }

  // VAR_STRING / VARCHAR / STRING / BLOB family and unknown types: raw text.
  return (row, payload, offset) => {
    const len = payload[offset]
    if (len === 0xfb) {
      row[key] = null
      return offset + 1
    }
    if (len < 0xfb) {
      const end = offset + 1 + len
      row[key] = payload.toString('utf8', offset + 1, end)
      return end
    }
    const cell = readTextCell(payload, offset)
    row[key] = cell.value
    return cell.next
  }
}

function castLONGLONGSlow(raw: string, mode: BigIntMode = 'safe'): bigint | number {
  return castBigIntValue(BigInt(raw), mode)
}

export function compileRowDecoder(
  columns: ColumnInfo[],
  typeParsers: MysqlTypeParsers = {},
  decodeOptions: DecodeOptions = {}
): CompiledRowDecoder {
  const keys = decodeOptions.rowsAsArray
    ? columns.map((_, i) => String(i))
    : precomputeColumnKeys(columns)
  const hasProtoKey = !decodeOptions.rowsAsArray && keys.includes('__proto__')
  const readers = columns.map((col, i) =>
    compileCellReader(col, typeParsers, keys[i], decodeOptions))
  return { keys, readers, rowsAsArray: decodeOptions.rowsAsArray, hasProtoKey }
}

export function decodeCompiledRow(
  payload: Buffer,
  decoder: CompiledRowDecoder
): Row {
  const row: Row = decoder.rowsAsArray
    ? ([] as unknown as Row)
    : decoder.hasProtoKey
      ? (Object.create(null) as Row)
      : {}
  let offset = 0
  const { readers } = decoder
  for (let i = 0; i < readers.length; i++) {
    offset = readers[i](row, payload, offset)
  }
  return row
}

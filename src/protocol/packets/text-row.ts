import { readLengthEncodedString } from '../buffer-reader'
import { Types } from '../../utils/constants'
import type { ColumnInfo, MysqlTypeParsers, MysqlTypeParser } from '../../types'

type Row = Record<string, unknown>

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
    } else {
      const { value, bytesRead } = readLengthEncodedString(payload, offset)
      offset += bytesRead
      row[key] = castTextValue(value, col, typeParsers)
    }
  }

  return row
}

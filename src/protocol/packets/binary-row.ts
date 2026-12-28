import { readLengthEncodedInt } from '../buffer-reader'
import { Types, FieldFlags } from '../../utils/constants'
import type { ColumnInfo, MysqlTypeParsers } from '../../types'
import {
  castTextValue,
  isBinaryColumn,
  precomputeColumnKeys,
  readLengthEncodedBytes
} from './text-row'

type Row = Record<string, unknown>

interface BinaryValueResult {
  value: unknown
  bytesRead: number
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
  const milliseconds
    = length === 11 ? Math.floor(buf.readUInt32LE(offset + 8) / 1000) : 0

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

export function readBinaryValue(
  buf: Buffer,
  offset: number,
  col: ColumnInfo,
  typeParsers: MysqlTypeParsers = {}
): BinaryValueResult {
  const t = col.columnType

  if (t === Types.NULL) return { value: null, bytesRead: 0 }

  if (t === Types.TINY) {
    const v
      = col.flags & FieldFlags.UNSIGNED
        ? buf.readUInt8(offset)
        : buf.readInt8(offset)
    return { value: v, bytesRead: 1 }
  }

  if (t === Types.SHORT || t === Types.YEAR) {
    const v
      = col.flags & FieldFlags.UNSIGNED
        ? buf.readUInt16LE(offset)
        : buf.readInt16LE(offset)
    return { value: v, bytesRead: 2 }
  }

  if (t === Types.LONG || t === Types.INT24) {
    const v
      = col.flags & FieldFlags.UNSIGNED
        ? buf.readUInt32LE(offset)
        : buf.readInt32LE(offset)
    return { value: v, bytesRead: 4 }
  }

  if (t === Types.LONGLONG) {
    const v
      = col.flags & FieldFlags.UNSIGNED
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

  if (isBinaryColumn(col)) {
    const { value, bytesRead } = readLengthEncodedBytes(buf, offset)
    return { value, bytesRead }
  }

  const { value: len, bytesRead: lb } = readLengthEncodedInt(buf, offset)
  const rawLen = (len ?? 0) as number
  const raw
    = len === null
      ? null
      : buf.toString('utf8', offset + lb, offset + lb + rawLen)
  return {
    value: castTextValue(raw, col, typeParsers),
    bytesRead: lb + rawLen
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
  const keys = precomputeColumnKeys(columns)

  for (let i = 0; i < columns.length; i++) {
    const key = keys[i]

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

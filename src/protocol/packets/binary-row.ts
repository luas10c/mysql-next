import { readLengthEncodedInt } from '../buffer-reader'
import { Types, FieldFlags } from '../../utils/constants'
import type { ColumnInfo, MysqlTypeParsers } from '../../types'
import {
  castBigIntValue,
  castTextValue,
  isBinaryColumn,
  parseTimezoneOffset,
  precomputeColumnKeys,
  readLengthEncodedBytes,
  type DecodeOptions
} from './text-row'

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

export function float32Shortest(value: number): number {
  if (!Number.isFinite(value) || value === 0) return value
  for (let precision = 1; precision <= 9; precision++) {
    const text = value.toPrecision(precision)
    if (Math.fround(Number(text)) === value) return Number(text)
  }
  return value
}

type Row = Record<string, unknown>

interface BinaryValueResult {
  value: unknown
  bytesRead: number
}

function readBinaryDateTime(
  buf: Buffer,
  offset: number,
  decodeOptions: DecodeOptions = {}
): BinaryValueResult {
  const length = buf.readUInt8(offset)

  if (length === 0) return { value: null, bytesRead: 1 }

  const year = buf.readUInt16LE(offset + 1)
  const month = buf.readUInt8(offset + 3)
  const day = buf.readUInt8(offset + 4)
  const hours = length >= 7 ? buf.readUInt8(offset + 5) : 0
  const minutes = length >= 7 ? buf.readUInt8(offset + 6) : 0
  const seconds = length >= 7 ? buf.readUInt8(offset + 7) : 0
  const micros = length === 11 ? buf.readUInt32LE(offset + 8) : 0
  const milliseconds = Math.floor(micros / 1000)

  if (decodeOptions.dateStrings) {
    const date = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`
    if (length < 7) return { value: date, bytesRead: length + 1 }
    const time = `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)}`
    const fraction = length === 11 ? `.${pad(micros, 6)}` : ''
    return { value: `${date} ${time}${fraction}`, bytesRead: length + 1 }
  }

  const offsetMinutes = parseTimezoneOffset(decodeOptions.timezone)
  if (offsetMinutes === null) {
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
  return {
    value: new Date(
      Date.UTC(
        year,
        month - 1,
        day,
        hours,
        minutes,
        seconds,
        milliseconds
      )
      - offsetMinutes * 60_000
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
  typeParsers: MysqlTypeParsers = {},
  decodeOptions: DecodeOptions = {}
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
    return { value: castBigIntValue(v, decodeOptions.bigintMode), bytesRead: 8 }
  }

  if (t === Types.FLOAT)
    return { value: float32Shortest(buf.readFloatLE(offset)), bytesRead: 4 }
  if (t === Types.DOUBLE)
    return { value: buf.readDoubleLE(offset), bytesRead: 8 }

  if (t === Types.DATE || t === Types.DATETIME || t === Types.TIMESTAMP) {
    return readBinaryDateTime(buf, offset, decodeOptions)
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
    value: castTextValue(raw, col, typeParsers, decodeOptions),
    bytesRead: lb + rawLen
  }
}

export type BinaryCellReader = (
  row: Row,
  payload: Buffer,
  offset: number
) => number

export interface CompiledBinaryRowDecoder {
  keys: string[]
  readers: BinaryCellReader[]
  nullByteOffsets: number[]
  nullBitMasks: number[]
  nullBitmapSize: number
  rowsAsArray?: boolean
  hasProtoKey?: boolean
  fastDecode?: (payload: Buffer) => Row
}

function buildBinaryValueExpr(
  col: ColumnInfo,
  off: string
): { expr: string, advance: string } | null {
  const t = col.columnType
  const unsigned = (col.flags & FieldFlags.UNSIGNED) !== 0
  if (t === Types.NULL) return { expr: 'null', advance: '' }
  if (t === Types.TINY) {
    return {
      expr: unsigned ? `buf.readUInt8(${off})` : `buf.readInt8(${off})`,
      advance: `${off}+=1;`
    }
  }
  if (t === Types.SHORT || t === Types.YEAR) {
    return {
      expr: unsigned ? `buf.readUInt16LE(${off})` : `buf.readInt16LE(${off})`,
      advance: `${off}+=2;`
    }
  }
  if (t === Types.LONG || t === Types.INT24) {
    return {
      expr: unsigned ? `buf.readUInt32LE(${off})` : `buf.readInt32LE(${off})`,
      advance: `${off}+=4;`
    }
  }
  if (t === Types.FLOAT) {
    return { expr: `float32Shortest(buf.readFloatLE(${off}))`, advance: `${off}+=4;` }
  }
  if (t === Types.DOUBLE) {
    return { expr: `buf.readDoubleLE(${off})`, advance: `${off}+=8;` }
  }
  if (t === Types.LONGLONG) {
    const read = unsigned ? `buf.readBigUInt64LE(${off})` : `buf.readBigInt64LE(${off})`
    return { expr: `castBigIntValue(${read},bigintMode)`, advance: `${off}+=8;` }
  }
  if (
    !isBinaryColumn(col)
    && (t === Types.VAR_STRING || t === Types.VARCHAR || t === Types.STRING)
  ) {
    return { expr: `readStr(buf)`, advance: '' }
  }
  return null
}

function compileFastBinaryDecoder(
  columns: ColumnInfo[],
  keys: string[],
  nullByteOffsets: number[],
  nullBitMasks: number[],
  nullBitmapSize: number,
  decodeOptions: DecodeOptions
): ((payload: Buffer) => Row) | undefined {
  if (columns.length === 0 || decodeOptions.rowsAsArray) return undefined
  const lines: string[] = [`let o=${1 + nullBitmapSize},l=0;`]
  const props: string[] = []

  for (let i = 0; i < columns.length; i++) {
    const spec = buildBinaryValueExpr(columns[i], 'o')
    if (!spec) return undefined
    const v = `v${i}`
    const cond = `buf[${nullByteOffsets[i]}]&${nullBitMasks[i]}`
    if (spec.expr === 'readStr(buf)') {
      lines.push(
        `let ${v}=null;if(!(${cond})){l=buf[o];if(l<0xfb){${v}=buf.toString('utf8',o+1,o+1+l);o+=1+l;}else{const s=readStr(buf,o);${v}=s.v;o=s.o;}}`
      )
    }
    else {
      lines.push(
        `let ${v}=null;if(!(${cond})){${v}=${spec.expr};${spec.advance}}`
      )
    }
    props.push(`${JSON.stringify(keys[i])}:${v}`)
  }

  lines.push(`return{${props.join(',')}};`)
  try {
    const readStr = (buf: Buffer, off: number) => {
      const len = buf[off]
      if (len === 0xfb) return { v: null, o: off + 1 }
      if (len === 0xfc) {
        const n = buf.readUInt16LE(off + 1)
        return { v: buf.toString('utf8', off + 3, off + 3 + n), o: off + 3 + n }
      }
      if (len === 0xfd) {
        const n = buf[off + 1] | (buf[off + 2] << 8) | (buf[off + 3] << 16)
        return { v: buf.toString('utf8', off + 4, off + 4 + n), o: off + 4 + n }
      }
      if (len === 0xfe) {
        const n = Number(buf.readBigUInt64LE(off + 1))
        return { v: buf.toString('utf8', off + 9, off + 9 + n), o: off + 9 + n }
      }
      return { v: null, o: off + 1 }
    }
    const factory = new Function(
      'float32Shortest',
      'castBigIntValue',
      'bigintMode',
      'readStr',
      `return function decode(buf){${lines.join('')}}`
    )
    return factory(float32Shortest, castBigIntValue, decodeOptions.bigintMode, readStr) as (
      payload: Buffer
    ) => Row
  }
  catch {
    return undefined
  }
}

function compileBinaryCellReader(
  col: ColumnInfo,
  key: string,
  typeParsers: MysqlTypeParsers,
  decodeOptions: DecodeOptions
): BinaryCellReader {
  const t = col.columnType
  const unsigned = (col.flags & FieldFlags.UNSIGNED) !== 0

  if (t === Types.NULL) {
    return (row, _buf, offset) => {
      row[key] = null
      return offset
    }
  }
  if (t === Types.TINY) {
    return unsigned
      ? (row, buf, offset) => {
          row[key] = buf.readUInt8(offset)
          return offset + 1
        }
      : (row, buf, offset) => {
          row[key] = buf.readInt8(offset)
          return offset + 1
        }
  }
  if (t === Types.SHORT || t === Types.YEAR) {
    return unsigned
      ? (row, buf, offset) => {
          row[key] = buf.readUInt16LE(offset)
          return offset + 2
        }
      : (row, buf, offset) => {
          row[key] = buf.readInt16LE(offset)
          return offset + 2
        }
  }
  if (t === Types.LONG || t === Types.INT24) {
    return unsigned
      ? (row, buf, offset) => {
          row[key] = buf.readUInt32LE(offset)
          return offset + 4
        }
      : (row, buf, offset) => {
          row[key] = buf.readInt32LE(offset)
          return offset + 4
        }
  }
  if (t === Types.LONGLONG) {
    const mode = decodeOptions.bigintMode
    return (row, buf, offset) => {
      row[key] = castBigIntValue(
        unsigned ? buf.readBigUInt64LE(offset) : buf.readBigInt64LE(offset),
        mode
      )
      return offset + 8
    }
  }
  if (t === Types.FLOAT) {
    return (row, buf, offset) => {
      row[key] = float32Shortest(buf.readFloatLE(offset))
      return offset + 4
    }
  }
  if (t === Types.DOUBLE) {
    return (row, buf, offset) => {
      row[key] = buf.readDoubleLE(offset)
      return offset + 8
    }
  }
  if (t === Types.DATE || t === Types.DATETIME || t === Types.TIMESTAMP) {
    return (row, buf, offset) => {
      const { value, bytesRead } = readBinaryDateTime(buf, offset, decodeOptions)
      row[key] = value
      return offset + bytesRead
    }
  }
  if (t === Types.TIME) {
    return (row, buf, offset) => {
      const { value, bytesRead } = readBinaryTime(buf, offset)
      row[key] = value
      return offset + bytesRead
    }
  }
  return (row, buf, offset) => {
    const { value, bytesRead } = readBinaryValue(buf, offset, col, typeParsers, decodeOptions)
    row[key] = value
    return offset + bytesRead
  }
}

export function compileBinaryRowDecoder(
  columns: ColumnInfo[],
  typeParsers: MysqlTypeParsers = {},
  decodeOptions: DecodeOptions = {}
): CompiledBinaryRowDecoder {
  const keys = decodeOptions.rowsAsArray
    ? columns.map((_, i) => String(i))
    : precomputeColumnKeys(columns)
  const hasProtoKey = !decodeOptions.rowsAsArray && keys.includes('__proto__')
  const nullByteOffsets = new Array<number>(columns.length)
  const nullBitMasks = new Array<number>(columns.length)
  const readers = new Array<BinaryCellReader>(columns.length)

  for (let i = 0; i < columns.length; i++) {
    nullByteOffsets[i] = 1 + ((i + 2) >> 3)
    nullBitMasks[i] = 1 << ((i + 2) & 7)
    readers[i] = compileBinaryCellReader(columns[i], keys[i], typeParsers, decodeOptions)
  }

  const nullBitmapSize = Math.ceil((columns.length + 2) / 8)
  const hasCustomParser = Object.keys(typeParsers).length > 0
  const fastDecode = !hasProtoKey && !hasCustomParser
    ? compileFastBinaryDecoder(
        columns,
        keys,
        nullByteOffsets,
        nullBitMasks,
        nullBitmapSize,
        decodeOptions
      )
    : undefined

  return {
    keys,
    readers,
    nullByteOffsets,
    nullBitMasks,
    nullBitmapSize,
    rowsAsArray: decodeOptions.rowsAsArray,
    hasProtoKey,
    fastDecode
  }
}

export function decodeCompiledBinaryRow(
  payload: Buffer,
  decoder: CompiledBinaryRowDecoder
): Row {
  if (decoder.fastDecode) return decoder.fastDecode(payload)
  const row: Row = decoder.rowsAsArray
    ? ([] as unknown as Row)
    : decoder.hasProtoKey
      ? (Object.create(null) as Row)
      : {}
  let offset = 1 + decoder.nullBitmapSize
  const { keys, readers, nullByteOffsets, nullBitMasks } = decoder

  for (let i = 0; i < readers.length; i++) {
    if (payload[nullByteOffsets[i]] & nullBitMasks[i]) {
      row[keys[i]] = null
      continue
    }
    offset = readers[i](row, payload, offset)
  }

  return row
}

export function decodeBinaryRow(
  payload: Buffer,
  columns: ColumnInfo[],
  typeParsers: MysqlTypeParsers = {},
  decodeOptions: DecodeOptions = {}
): Row {
  return decodeCompiledBinaryRow(
    payload,
    compileBinaryRowDecoder(columns, typeParsers, decodeOptions)
  )
}

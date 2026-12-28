import { Types } from '../utils/constants'
import { BufferWriter } from '../protocol/buffer-writer'
import type { SqlPrimitive } from '../types'

export function encodeDateTime(value: Date): Buffer {
  if (Number.isNaN(value.getTime())) {
    throw new Error('Invalid Date cannot be used in SQL')
  }

  const year = value.getFullYear()
  const month = value.getMonth() + 1
  const day = value.getDate()
  const hours = value.getHours()
  const minutes = value.getMinutes()
  const seconds = value.getSeconds()
  const milliseconds = value.getMilliseconds()

  if (hours === 0 && minutes === 0 && seconds === 0 && milliseconds === 0) {
    const buffer = Buffer.alloc(5)
    buffer[0] = 4
    buffer.writeUInt16LE(year, 1)
    buffer[3] = month
    buffer[4] = day
    return buffer
  }

  if (milliseconds === 0) {
    const buffer = Buffer.alloc(8)
    buffer[0] = 7
    buffer.writeUInt16LE(year, 1)
    buffer[3] = month
    buffer[4] = day
    buffer[5] = hours
    buffer[6] = minutes
    buffer[7] = seconds
    return buffer
  }

  const buffer = Buffer.alloc(12)
  buffer[0] = 11
  buffer.writeUInt16LE(year, 1)
  buffer[3] = month
  buffer[4] = day
  buffer[5] = hours
  buffer[6] = minutes
  buffer[7] = seconds
  buffer.writeUInt32LE(milliseconds * 1000, 8)
  return buffer
}

const INT64_MAX = 9223372036854775807n
const UINT64_MAX = 18446744073709551615n
const INT64_MIN = -9223372036854775808n

export function getMysqlType(val: SqlPrimitive): number {
  if (val === null || val === undefined) return Types.NULL
  if (typeof val === 'boolean') return Types.TINY
  if (typeof val === 'number' && !Number.isFinite(val)) {
    throw new Error('Non-finite numbers cannot be used in SQL')
  }
  if (typeof val === 'number' && Number.isInteger(val) && Number.isSafeInteger(val)) {
    return val >= -0x80000000 && val <= 0x7fffffff ? Types.LONG : Types.LONGLONG
  }
  // Non-integers and integers beyond the safe range go as DOUBLE.
  if (typeof val === 'number') return Types.DOUBLE
  if (typeof val === 'bigint') {
    if (val < INT64_MIN || val > UINT64_MAX) {
      throw new RangeError('BigInt parameter out of 64-bit range')
    }
    return Types.LONGLONG
  }
  if (val instanceof Date) return Types.DATETIME
  if (Buffer.isBuffer(val)) return Types.BLOB
  if (typeof val === 'string') return Types.VAR_STRING
  // Fail loudly instead of silently serializing "[object Object]"/"1,2".
  throw new TypeError(`Unsupported parameter type: ${typeof val}`)
}

export function buildTypeBuffer(values: SqlPrimitive[]): Buffer {
  const buf = Buffer.alloc(values.length * 2)
  values.forEach((v, i) => {
    buf.writeUInt8(getMysqlType(v), i * 2)
    // Second byte is the unsigned flag: set it for bigints above int64.
    buf.writeUInt8(
      typeof v === 'bigint' && v > INT64_MAX ? 0x80 : 0,
      i * 2 + 1
    )
  })
  return buf
}

function writeValues(writer: BufferWriter, values: SqlPrimitive[]): void {
  for (const val of values) {
    if (val === null || val === undefined) continue

    if (typeof val === 'boolean') {
      writer.writeUInt8(val ? 1 : 0)
    }
    else if (
      typeof val === 'number'
      && Number.isInteger(val)
      && Number.isSafeInteger(val)
    ) {
      if (val >= -0x80000000 && val <= 0x7fffffff) {
        writer.writeInt32LE(val)
      }
      else {
        writer.writeBigInt64LE(BigInt(val))
      }
    }
    else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        throw new Error('Non-finite numbers cannot be used in SQL')
      }
      writer.writeDoubleLE(val)
    }
    else if (typeof val === 'bigint') {
      if (val > INT64_MAX) writer.writeBigUInt64LE(val)
      else writer.writeBigInt64LE(val)
    }
    else if (val instanceof Date) {
      writer.writeBuffer(encodeDateTime(val))
    }
    else if (Buffer.isBuffer(val)) {
      writer.writeLengthEncodedInt(val.length)
      writer.writeBuffer(val)
    }
    else if (typeof val === 'string') {
      writer.writeLengthEncodedString(val)
    }
    else {
      throw new TypeError(`Unsupported parameter type: ${typeof val}`)
    }
  }
}

export function buildValuesBuffer(values: SqlPrimitive[]): Buffer {
  const writer = new BufferWriter()
  writeValues(writer, values)
  return writer.toBuffer()
}

export function buildExecutePayload(
  stmtId: number,
  values: SqlPrimitive[]
): Buffer {
  // Assemble header, null bitmap, types and values in a single buffer
  // instead of concatenating (and copying) each part separately.
  const writer = new BufferWriter()
  writer.writeUInt8(0x17) // COM_STMT_EXECUTE
  writer.writeUInt32LE(stmtId)
  writer.writeUInt8(0x00)
  writer.writeUInt32LE(1)

  const nullBitmap = Buffer.alloc(Math.ceil(values.length / 8), 0)
  values.forEach((v, i) => {
    if (v === null || v === undefined)
      nullBitmap[Math.floor(i / 8)] |= 1 << (i % 8)
  })
  writer.writeBuffer(nullBitmap)
  writer.writeUInt8(0x01)
  writer.writeBuffer(buildTypeBuffer(values))
  writeValues(writer, values)
  return writer.toBuffer()
}

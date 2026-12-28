export class BufferReader {
  private buffer: Buffer
  public offset: number

  constructor(buffer: Buffer, offset = 0) {
    this.buffer = buffer
    this.offset = offset
  }

  setBuffer(buffer: Buffer, offset = 0): void {
    this.buffer = buffer
    this.offset = offset
  }

  get length(): number {
    return this.buffer.length - this.offset
  }

  readUInt8(): number {
    const val = this.buffer[this.offset]
    this.offset += 1
    return val
  }

  readInt8(): number {
    const val = this.buffer.readInt8(this.offset)
    this.offset += 1
    return val
  }

  readUInt16LE(): number {
    const val = this.buffer.readUInt16LE(this.offset)
    this.offset += 2
    return val
  }

  readInt16LE(): number {
    const val = this.buffer.readInt16LE(this.offset)
    this.offset += 2
    return val
  }

  readUInt24LE(): number {
    const val
      = this.buffer[this.offset]
        | (this.buffer[this.offset + 1] << 8)
        | (this.buffer[this.offset + 2] << 16)
    this.offset += 3
    return val
  }

  readUInt32LE(): number {
    const val = this.buffer.readUInt32LE(this.offset)
    this.offset += 4
    return val
  }

  readInt32LE(): number {
    const val = this.buffer.readInt32LE(this.offset)
    this.offset += 4
    return val
  }

  readBigInt64LE(): bigint {
    const val = this.buffer.readBigInt64LE(this.offset)
    this.offset += 8
    return val
  }

  readBigUInt64LE(): bigint {
    const val = this.buffer.readBigUInt64LE(this.offset)
    this.offset += 8
    return val
  }

  readFloatLE(): number {
    const val = this.buffer.readFloatLE(this.offset)
    this.offset += 4
    return val
  }

  readDoubleLE(): number {
    const val = this.buffer.readDoubleLE(this.offset)
    this.offset += 8
    return val
  }

  readLengthEncodedInt(): number | null {
    if (this.offset >= this.buffer.length) return null
    const first = this.buffer[this.offset++]
    if (first < 0xfb) return first
    if (first === 0xfb) return null
    if (first === 0xfc) return this.readUInt16LE()
    if (first === 0xfd) return this.readUInt24LE()
    if (first === 0xfe) return Number(this.readBigUInt64LE())
    return null
  }

  readLengthEncodedString(): string | null {
    const len = this.readLengthEncodedInt()
    if (len === null) return null
    const str = this.buffer.toString('utf8', this.offset, this.offset + len)
    this.offset += len
    return str
  }

  readNullTerminatedString(encoding: BufferEncoding = 'utf8'): string {
    const end = this.buffer.indexOf(0, this.offset)
    if (end === -1) {
      const str = this.buffer.toString(encoding, this.offset)
      this.offset = this.buffer.length
      return str
    }
    const str = this.buffer.toString(encoding, this.offset, end)
    this.offset = end + 1
    return str
  }

  readSubarray(length: number): Buffer {
    const sub = this.buffer.subarray(this.offset, this.offset + length)
    this.offset += length
    return sub
  }
}

export function readUInt24LE(buffer: Buffer, offset: number): number {
  return buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16)
}

export function writeUInt24LE(buffer: Buffer, value: number, offset: number): void {
  buffer[offset] = value & 0xff
  buffer[offset + 1] = (value >> 8) & 0xff
  buffer[offset + 2] = (value >> 16) & 0xff
}

export function readLengthEncodedInt(
  buffer: Buffer,
  offset: number
): { value: number | null, bytesRead: number } {
  const first = buffer[offset]
  if (first < 0xfb) return { value: first, bytesRead: 1 }
  if (first === 0xfc)
    return { value: buffer.readUInt16LE(offset + 1), bytesRead: 3 }
  if (first === 0xfd)
    return { value: readUInt24LE(buffer, offset + 1), bytesRead: 4 }
  if (first === 0xfe)
    return { value: Number(buffer.readBigUInt64LE(offset + 1)), bytesRead: 9 }
  return { value: null, bytesRead: 1 }
}

export function readLengthEncodedBigInt(
  buffer: Buffer,
  offset: number
): { value: bigint | null, bytesRead: number } {
  const first = buffer[offset]
  if (first < 0xfb) return { value: BigInt(first), bytesRead: 1 }
  if (first === 0xfc)
    return { value: BigInt(buffer.readUInt16LE(offset + 1)), bytesRead: 3 }
  if (first === 0xfd)
    return { value: BigInt(readUInt24LE(buffer, offset + 1)), bytesRead: 4 }
  if (first === 0xfe)
    return { value: buffer.readBigUInt64LE(offset + 1), bytesRead: 9 }
  return { value: null, bytesRead: 1 }
}

export function readLengthEncodedString(
  buffer: Buffer,
  offset: number
): { value: string | null, bytesRead: number } {
  const { value: len, bytesRead } = readLengthEncodedInt(buffer, offset)
  if (len === null) return { value: null, bytesRead }
  return {
    value: buffer.toString('utf8', offset + bytesRead, offset + bytesRead + len),
    bytesRead: bytesRead + len
  }
}

export function readNullTerminatedString(
  buffer: Buffer,
  offset: number
): { value: string, bytesRead: number } {
  const end = buffer.indexOf(0, offset)
  if (end === -1) {
    return {
      value: buffer.toString('utf8', offset),
      bytesRead: buffer.length - offset
    }
  }
  return {
    value: buffer.toString('utf8', offset, end),
    bytesRead: end - offset + 1
  }
}

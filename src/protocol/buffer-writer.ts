export const MAX_PACKET_PAYLOAD_LENGTH = 0xffffff

export class BufferWriter {
  private buffer: Buffer
  public offset: number

  // 4KB covers the vast majority of parameter payloads; ensureCapacity()
  // doubles on demand, so oversized writes pay only one realloc.
  constructor(initialCapacity = 4096) {
    this.buffer = Buffer.allocUnsafe(initialCapacity)
    this.offset = 0
  }

  private ensureCapacity(additional: number): void {
    if (this.offset + additional > this.buffer.length) {
      const newCapacity = Math.max(
        this.buffer.length * 2,
        this.offset + additional
      )
      const newBuffer = Buffer.allocUnsafe(newCapacity)
      this.buffer.copy(newBuffer, 0, 0, this.offset)
      this.buffer = newBuffer
    }
  }

  reset(): void {
    this.offset = 0
  }

  writeUInt8(value: number): void {
    this.ensureCapacity(1)
    this.buffer[this.offset++] = value & 0xff
  }

  writeInt8(value: number): void {
    this.ensureCapacity(1)
    this.buffer.writeInt8(value, this.offset++)
  }

  writeUInt16LE(value: number): void {
    this.ensureCapacity(2)
    this.buffer.writeUInt16LE(value, this.offset)
    this.offset += 2
  }

  writeInt16LE(value: number): void {
    this.ensureCapacity(2)
    this.buffer.writeInt16LE(value, this.offset)
    this.offset += 2
  }

  writeUInt24LE(value: number): void {
    this.ensureCapacity(3)
    this.buffer[this.offset] = value & 0xff
    this.buffer[this.offset + 1] = (value >> 8) & 0xff
    this.buffer[this.offset + 2] = (value >> 16) & 0xff
    this.offset += 3
  }

  writeUInt32LE(value: number): void {
    this.ensureCapacity(4)
    this.buffer.writeUInt32LE(value, this.offset)
    this.offset += 4
  }

  writeInt32LE(value: number): void {
    this.ensureCapacity(4)
    this.buffer.writeInt32LE(value, this.offset)
    this.offset += 4
  }

  writeBigInt64LE(value: bigint): void {
    this.ensureCapacity(8)
    this.buffer.writeBigInt64LE(value, this.offset)
    this.offset += 8
  }

  writeBigUInt64LE(value: bigint): void {
    this.ensureCapacity(8)
    this.buffer.writeBigUInt64LE(value, this.offset)
    this.offset += 8
  }

  writeDoubleLE(value: number): void {
    this.ensureCapacity(8)
    this.buffer.writeDoubleLE(value, this.offset)
    this.offset += 8
  }

  writeLengthEncodedInt(value: number): void {
    if (value < 0xfb) {
      this.writeUInt8(value)
    }
    else if (value <= 0xffff) {
      this.writeUInt8(0xfc)
      this.writeUInt16LE(value)
    }
    else if (value <= 0xffffff) {
      this.writeUInt8(0xfd)
      this.writeUInt24LE(value)
    }
    else {
      this.writeUInt8(0xfe)
      this.writeBigInt64LE(BigInt(value))
    }
  }

  writeLengthEncodedString(str: string): void {
    const byteLen = Buffer.byteLength(str, 'utf8')
    this.writeLengthEncodedInt(byteLen)
    this.ensureCapacity(byteLen)
    this.buffer.write(str, this.offset, byteLen, 'utf8')
    this.offset += byteLen
  }

  writeNullTerminatedString(
    str: string,
    encoding: BufferEncoding = 'utf8'
  ): void {
    const byteLen = Buffer.byteLength(str, encoding)
    this.ensureCapacity(byteLen + 1)
    this.buffer.write(str, this.offset, byteLen, encoding)
    this.offset += byteLen
    this.buffer[this.offset++] = 0
  }

  writeBuffer(buf: Buffer): void {
    this.ensureCapacity(buf.length)
    buf.copy(this.buffer, this.offset)
    this.offset += buf.length
  }

  writeFill(byte: number, length: number): void {
    this.ensureCapacity(length)
    this.buffer.fill(byte, this.offset, this.offset + length)
    this.offset += length
  }

  toBuffer(): Buffer {
    return this.buffer.subarray(0, this.offset)
  }
}

export function writeUInt24LE(buffer: Buffer, value: number, offset: number): void {
  buffer[offset] = value & 0xff
  buffer[offset + 1] = (value >> 8) & 0xff
  buffer[offset + 2] = (value >> 16) & 0xff
}

export function buildPacket(payload: Buffer, sequenceId: number): Buffer {
  const packet = Buffer.allocUnsafe(4 + payload.length)
  packet[0] = payload.length & 0xff
  packet[1] = (payload.length >> 8) & 0xff
  packet[2] = (payload.length >> 16) & 0xff
  packet[3] = sequenceId & 0xff
  payload.copy(packet, 4)
  return packet
}

export function writeLengthEncodedInt(value: number): Buffer {
  if (value < 0xfb) {
    const buffer = Buffer.alloc(1)
    buffer[0] = value
    return buffer
  }
  if (value <= 0xffff) {
    const buffer = Buffer.alloc(3)
    buffer[0] = 0xfc
    buffer.writeUInt16LE(value, 1)
    return buffer
  }
  if (value <= 0xffffff) {
    const buffer = Buffer.alloc(4)
    buffer[0] = 0xfd
    buffer[1] = value & 0xff
    buffer[2] = (value >> 8) & 0xff
    buffer[3] = (value >> 16) & 0xff
    return buffer
  }
  const buffer = Buffer.alloc(9)
  buffer[0] = 0xfe
  buffer.writeBigUInt64LE(BigInt(value), 1)
  return buffer
}

export function writeLengthEncodedString(str: string): Buffer {
  const strBuf = Buffer.from(str, 'utf8')
  const lenBuf = writeLengthEncodedInt(strBuf.length)
  const buffer = Buffer.allocUnsafe(lenBuf.length + strBuf.length)
  lenBuf.copy(buffer, 0)
  strBuf.copy(buffer, lenBuf.length)
  return buffer
}

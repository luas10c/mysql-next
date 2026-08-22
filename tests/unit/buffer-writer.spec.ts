import { describe, it, expect } from '@jest/globals'
import { BufferWriter } from '#/protocol/buffer-writer'

describe('BufferWriter', () => {
  it('automatically grows buffer capacity when writing beyond initial capacity', () => {
    const writer = new BufferWriter(10)
    writer.writeFill(0x41, 20)
    expect(writer.offset).toBe(20)
    expect(writer.toBuffer().toString()).toBe('A'.repeat(20))
  })

  it('writes integer types, double values and fills buffers', () => {
    const writer = new BufferWriter(32)
    writer.writeInt8(-10)
    writer.writeInt16LE(-1234)
    writer.writeUInt32LE(0x12345678)
    writer.writeInt32LE(-123456)
    writer.writeDoubleLE(3.14159)
    writer.writeFill(0x00, 4)

    const buf = writer.toBuffer()
    expect(buf.readInt8(0)).toBe(-10)
    expect(buf.readInt16LE(1)).toBe(-1234)
    expect(buf.readUInt32LE(3)).toBe(0x12345678)
    expect(buf.readInt32LE(7)).toBe(-123456)
    expect(buf.readDoubleLE(11)).toBeCloseTo(3.14159)

    writer.reset()
    expect(writer.offset).toBe(0)
  })

  it('writes null terminated strings and length encoded ints > 0xffffff', () => {
    const writer = new BufferWriter(64)
    writer.writeNullTerminatedString('hello')
    writer.writeLengthEncodedInt(0x100000000)

    const buf = writer.toBuffer()
    expect(buf.toString('utf8', 0, 5)).toBe('hello')
    expect(buf[5]).toBe(0)
    expect(buf[6]).toBe(0xfe)
    expect(buf.readBigUInt64LE(7)).toBe(0x100000000n)
  })
})

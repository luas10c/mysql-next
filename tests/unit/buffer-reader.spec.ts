import { describe, it, expect } from '@jest/globals'
import {
  BufferReader,
  readNullTerminatedString,
  writeUInt24LE as writeUInt24Reader
} from '#/protocol/buffer-reader'

describe('BufferReader class & functions', () => {
  it('reads integers of all bit sizes', () => {
    const buf = Buffer.alloc(33)
    buf[0] = 0x12
    buf.writeInt8(-5, 1)
    buf.writeUInt16LE(0x1234, 2)
    buf.writeInt16LE(-1234, 4)
    buf[6] = 0x56
    buf[7] = 0x34
    buf[8] = 0x12
    buf.writeUInt32LE(0x12345678, 9)
    buf.writeInt32LE(-12345678, 13)
    buf.writeBigInt64LE(-9007199254740991n, 17)
    buf.writeBigUInt64LE(9007199254740991n, 25)

    const reader = new BufferReader(buf)
    expect(reader.offset).toBe(0)
    expect(reader.length).toBe(33)
    expect(reader.readUInt8()).toBe(0x12)
    expect(reader.readInt8()).toBe(-5)
    expect(reader.readUInt16LE()).toBe(0x1234)
    expect(reader.readInt16LE()).toBe(-1234)
    expect(reader.readUInt24LE()).toBe(0x123456)
    expect(reader.readUInt32LE()).toBe(0x12345678)
    expect(reader.readInt32LE()).toBe(-12345678)
    expect(reader.readBigInt64LE()).toBe(-9007199254740991n)
    expect(reader.readBigUInt64LE()).toBe(9007199254740991n)

    reader.setBuffer(buf)
    expect(reader.offset).toBe(0)
  })

  it('reads float and double values', () => {
    const buf = Buffer.alloc(12)
    buf.writeFloatLE(3.14, 0)
    buf.writeDoubleLE(2.718281828459, 4)

    const reader = new BufferReader(buf)
    expect(reader.readFloatLE()).toBeCloseTo(3.14)
    expect(reader.readDoubleLE()).toBeCloseTo(2.718281828459)
  })

  it('reads length encoded ints of all widths and handles end of buffer', () => {
    const buf = Buffer.alloc(21)
    buf[0] = 0x10
    buf[1] = 0xfb
    buf[2] = 0xfc
    buf.writeUInt16LE(0x1234, 3)
    buf[5] = 0xfd
    buf[6] = 0x56
    buf[7] = 0x34
    buf[8] = 0x12
    buf[9] = 0xfe
    buf.writeBigUInt64LE(100n, 10)
    buf[20] = 0xff // invalid length marker byte

    const reader = new BufferReader(buf)
    expect(reader.readLengthEncodedInt()).toBe(0x10)
    expect(reader.readLengthEncodedInt()).toBeNull()
    expect(reader.readLengthEncodedInt()).toBe(0x1234)
    expect(reader.readLengthEncodedInt()).toBe(0x123456)
    expect(reader.readLengthEncodedInt()).toBe(100)

    reader.offset = 20
    expect(reader.readLengthEncodedInt()).toBeNull()

    reader.offset = 21
    expect(reader.readLengthEncodedInt()).toBeNull()
  })

  it('reads length encoded strings and null terminated strings', () => {
    const buf = Buffer.concat([
      Buffer.from([5]),
      Buffer.from('hello'),
      Buffer.from([0xfb]),
      Buffer.from('world\0extra')
    ])

    const reader = new BufferReader(buf)
    expect(reader.readLengthEncodedString()).toBe('hello')
    expect(reader.readLengthEncodedString()).toBeNull()
    expect(reader.readNullTerminatedString()).toBe('world')
    expect(reader.readSubarray(5).toString()).toBe('extra')
  })

  it('reads null terminated strings without trailing null byte', () => {
    const buf = Buffer.from('nonull')
    const reader = new BufferReader(buf)
    expect(reader.readNullTerminatedString()).toBe('nonull')
    expect(reader.offset).toBe(6)
  })

  it('covers standalone readNullTerminatedString with and without null byte', () => {
    const b = Buffer.alloc(3)
    writeUInt24Reader(b, 0x123456, 0)
    expect(b).toEqual(Buffer.from([0x56, 0x34, 0x12]))

    const res = readNullTerminatedString(Buffer.from('hello'), 0)
    expect(res).toEqual({ value: 'hello', bytesRead: 5 })

    const resNull = readNullTerminatedString(Buffer.from('hello\0world'), 0)
    expect(resNull).toEqual({ value: 'hello', bytesRead: 6 })
  })
})

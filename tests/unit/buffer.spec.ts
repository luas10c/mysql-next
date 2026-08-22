import { describe, it, expect } from '@jest/globals'

import {
  readLengthEncodedInt,
  readLengthEncodedString,
  readNullTerminatedString,
  readUInt24LE
} from '#/protocol/buffer-reader'
import {
  buildPacket,
  writeLengthEncodedInt,
  writeLengthEncodedString,
  writeUInt24LE
} from '#/protocol/buffer-writer'

describe('buffer helpers', () => {
  it('reads and writes uint24 values', () => {
    const buffer = Buffer.alloc(3)
    writeUInt24LE(buffer, 0x123456, 0)
    expect(buffer).toEqual(Buffer.from([0x56, 0x34, 0x12]))
    expect(readUInt24LE(buffer, 0)).toBe(0x123456)
  })

  it('reads length encoded ints for all supported widths', () => {
    expect(readLengthEncodedInt(Buffer.from([0xfa]), 0)).toEqual({
      value: 0xfa,
      bytesRead: 1
    })
    expect(readLengthEncodedInt(Buffer.from([0xfc, 0x34, 0x12]), 0)).toEqual({
      value: 0x1234,
      bytesRead: 3
    })
    expect(
      readLengthEncodedInt(Buffer.from([0xfd, 0x56, 0x34, 0x12]), 0)
    ).toEqual({ value: 0x123456, bytesRead: 4 })

    const big = Buffer.alloc(9)
    big[0] = 0xfe
    big.writeBigUInt64LE(9n, 1)
    expect(readLengthEncodedInt(big, 0)).toEqual({ value: 9, bytesRead: 9 })
    expect(readLengthEncodedInt(Buffer.from([0xff]), 0)).toEqual({
      value: null,
      bytesRead: 1
    })
  })

  it('writes length encoded ints for all supported widths', () => {
    expect(writeLengthEncodedInt(1)).toEqual(Buffer.from([1]))
    expect(writeLengthEncodedInt(0xffff)).toEqual(
      Buffer.from([0xfc, 0xff, 0xff])
    )
    expect(writeLengthEncodedInt(0xffffff)).toEqual(
      Buffer.from([0xfd, 0xff, 0xff, 0xff])
    )
    const encoded = writeLengthEncodedInt(0x1ffffffff)
    expect(encoded[0]).toBe(0xfe)
    expect(encoded.readBigUInt64LE(1)).toBe(0x1ffffffffn)
  })

  it('writes and reads length encoded strings', () => {
    const encoded = writeLengthEncodedString('hello')
    expect(encoded).toEqual(Buffer.from([5, 104, 101, 108, 108, 111]))
    expect(readLengthEncodedString(encoded, 0)).toEqual({
      value: 'hello',
      bytesRead: 6
    })
    expect(readLengthEncodedString(Buffer.from([0xff]), 0)).toEqual({
      value: null,
      bytesRead: 1
    })
  })

  it('reads null terminated strings and builds packets', () => {
    expect(readNullTerminatedString(Buffer.from('hi\0rest'), 0)).toEqual({
      value: 'hi',
      bytesRead: 3
    })

    const packet = buildPacket(Buffer.from('ok'), 7)
    expect(packet).toEqual(Buffer.from([2, 0, 0, 7, 111, 107]))
  })
})

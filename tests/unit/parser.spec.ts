import { describe, expect, it, jest } from '@jest/globals'

import { PacketParser } from '#/parser'
import { buildPacket, MAX_PACKET_PAYLOAD_LENGTH } from '#/buffer'

describe('PacketParser', () => {
  it('parses complete packets from one chunk', () => {
    const parser = new PacketParser()
    const onPacket = jest.fn()
    parser.on('packet', onPacket)

    parser.push(buildPacket(Buffer.from('abc'), 1))

    expect(onPacket).toHaveBeenCalledWith({
      sequenceId: 1,
      payload: Buffer.from('abc')
    })
  })

  it('waits for more data when packet is incomplete', () => {
    const parser = new PacketParser()
    const onPacket = jest.fn()
    parser.on('packet', onPacket)

    const packet = buildPacket(Buffer.from('hello'), 2)
    parser.push(packet.subarray(0, 3))
    expect(onPacket).not.toHaveBeenCalled()

    parser.push(packet.subarray(3))
    expect(onPacket).toHaveBeenCalledTimes(1)
  })

  it('keeps buffering when only the packet header is available', () => {
    const parser = new PacketParser()
    const onPacket = jest.fn()
    parser.on('packet', onPacket)

    parser.push(Buffer.from([5, 0, 0, 0]))

    expect(onPacket).not.toHaveBeenCalled()
  })

  it('parses multiple packets from buffered chunks', () => {
    const parser = new PacketParser()
    const onPacket = jest.fn()
    parser.on('packet', onPacket)

    const combined = Buffer.concat([
      buildPacket(Buffer.from('a'), 0),
      buildPacket(Buffer.from('bc'), 1)
    ])

    parser.push(combined)

    expect(onPacket).toHaveBeenNthCalledWith(1, {
      sequenceId: 0,
      payload: Buffer.from('a')
    })
    expect(onPacket).toHaveBeenNthCalledWith(2, {
      sequenceId: 1,
      payload: Buffer.from('bc')
    })
  })

  it('reassembles split protocol packets larger than the mysql packet limit', () => {
    const parser = new PacketParser()
    const onPacket = jest.fn()
    parser.on('packet', onPacket)

    const chunk = Buffer.alloc(MAX_PACKET_PAYLOAD_LENGTH, 0x61)
    const first = buildPacket(chunk, 0)
    const second = buildPacket(Buffer.from('tail'), 1)

    parser.push(first)
    parser.push(second)

    expect(onPacket).toHaveBeenCalledTimes(1)

    const received = onPacket.mock.calls[0][0] as {
      sequenceId: number
      payload: Buffer
    }

    expect(received.sequenceId).toBe(1)
    expect(received.payload).toHaveLength(MAX_PACKET_PAYLOAD_LENGTH + 4)
    expect(received.payload.subarray(0, 16).equals(chunk.subarray(0, 16))).toBe(
      true
    )
    expect(received.payload.subarray(-4).equals(Buffer.from('tail'))).toBe(true)
  })
})

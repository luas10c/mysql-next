import { describe, expect, it, jest } from '@jest/globals'

import { PacketParser } from '#/protocol/packet-parser'
import { buildPacket, MAX_PACKET_PAYLOAD_LENGTH } from '#/protocol/buffer-writer'
import type { Packet } from '#/protocol/packet-parser'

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

  it('ignores empty chunks and handles headers split across chunks', () => {
    const parser = new PacketParser()
    const onPacket = jest.fn()
    parser.on('packet', onPacket)
    parser.push(Buffer.alloc(0))
    const packet = buildPacket(Buffer.from('hi'), 3)
    parser.push(packet.subarray(0, 2))
    parser.push(packet.subarray(2, 4))
    expect(onPacket).not.toHaveBeenCalled()
    parser.push(packet.subarray(4))
    expect(onPacket).toHaveBeenCalledTimes(1)
  })

  it('buffers a trailing partial packet after a complete one', () => {
    const parser = new PacketParser()
    const onPacket = jest.fn()
    parser.on('packet', onPacket)
    const first = buildPacket(Buffer.from('a'), 0)
    const second = buildPacket(Buffer.from('bc'), 1)
    parser.push(Buffer.concat([first, second.subarray(0, 3)]))
    expect(onPacket).toHaveBeenCalledTimes(1)
    parser.push(second.subarray(3))
    expect(onPacket).toHaveBeenCalledTimes(2)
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

  it('supports constructor callback parameter', () => {
    const onPacket = jest.fn()
    const parser = new PacketParser(onPacket)

    parser.push(buildPacket(Buffer.from('test'), 1))
    expect(onPacket).toHaveBeenCalledWith({ sequenceId: 1, payload: Buffer.from('test') })
  })

  it('dispatches each packet exactly once when callback and listener are both attached', () => {
    const onPacket = jest.fn()
    const listener = jest.fn()
    const parser = new PacketParser(onPacket)
    parser.on('packet', listener)

    parser.push(buildPacket(Buffer.from('ab'), 3))

    expect(onPacket).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledTimes(1)
    // Callback receives a reusable envelope; listeners get their own object.
    const cbPacket = onPacket.mock.calls[0][0] as Packet
    const listenerPacket = listener.mock.calls[0][0] as Packet
    expect(cbPacket.sequenceId).toBe(listenerPacket.sequenceId)
    expect(cbPacket.payload).toEqual(listenerPacket.payload)
  })

  it('does nothing when no callback or listeners are attached', () => {
    const parser = new PacketParser()

    expect(() => parser.push(buildPacket(Buffer.from('a'), 0))).not.toThrow()
  })

  it('rejects accumulated packets exceeding the configured max total size', () => {
    const parser = new PacketParser(undefined, MAX_PACKET_PAYLOAD_LENGTH - 1)
    const onPacket = jest.fn()
    parser.on('packet', onPacket)

    const chunk = Buffer.alloc(MAX_PACKET_PAYLOAD_LENGTH, 0x61)
    expect(() => parser.push(buildPacket(chunk, 0))).toThrow(
      'Received packet larger than max allowed size'
    )
    expect(onPacket).not.toHaveBeenCalled()
  })

  it('keeps remaining partial packet data buffered after parsing complete packet', () => {
    const parser = new PacketParser()
    const onPacket = jest.fn()
    parser.on('packet', onPacket)

    const fullPacket = buildPacket(Buffer.from('a'), 1)
    const partialPacketHeader = Buffer.from([5, 0, 0]) // 3 of 4 header bytes

    parser.push(Buffer.concat([fullPacket, partialPacketHeader]))
    expect(onPacket).toHaveBeenCalledTimes(1)
    parser.push(Buffer.concat([Buffer.from([0]), Buffer.from('hello')]))
    expect(onPacket).toHaveBeenCalledTimes(2)
  })
})

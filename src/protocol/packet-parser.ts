import { EventEmitter } from 'node:events'
import { readUInt24LE } from './buffer-reader'

const HEADER_SIZE = 4
const MAX_PACKET_PAYLOAD_LENGTH = 0xffffff
// MySQL protocol hard limit: max_allowed_packet can never exceed 1GB.
// Guarding the accumulated size prevents OOM from hostile/truncated streams.
const DEFAULT_MAX_TOTAL_PACKET_SIZE = 0x40000000

export interface Packet {
  sequenceId: number
  payload: Buffer
}

export type PacketCallback = (packet: Packet) => void

export class PacketParser extends EventEmitter {
  // Chunks are accumulated without copying; they are concatenated once a
  // complete packet is buffered (previously every push copied the whole
  // accumulated buffer, which is quadratic for large packets).
  private _chunks: Buffer[] = []
  private _bytesBuffered = 0
  private _largePacketChunks: Buffer[] = []
  private _largePacketBytes = 0
  private _onPacket?: PacketCallback
  private _envelope: Packet | null = null
  private readonly _maxTotalSize: number

  constructor(
    onPacket?: PacketCallback,
    maxTotalSize: number = DEFAULT_MAX_TOTAL_PACKET_SIZE
  ) {
    super()
    this._onPacket = onPacket
    this._maxTotalSize = maxTotalSize
  }

  setOnPacket(callback: PacketCallback | undefined): void {
    this._onPacket = callback
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return
    this._chunks.push(chunk)
    this._bytesBuffered += chunk.length
    this._parse()
  }

  private _firstPacketLength(): number | null {
    if (this._bytesBuffered < HEADER_SIZE) return null
    let header: Buffer
    const first = this._chunks[0]
    if (first.length >= HEADER_SIZE) {
      header = first
    }
    else {
      const parts: Buffer[] = []
      let needed = HEADER_SIZE
      for (const chunk of this._chunks) {
        const take = chunk.subarray(0, needed)
        parts.push(take)
        needed -= take.length
        if (needed === 0) break
      }
      header = Buffer.concat(parts, HEADER_SIZE)
    }
    return HEADER_SIZE + readUInt24LE(header, 0)
  }

  private _parse(): void {
    const firstPacketLength = this._firstPacketLength()
    if (firstPacketLength === null || this._bytesBuffered < firstPacketLength) {
      return
    }

    const buffer = this._chunks.length === 1
      ? this._chunks[0]
      : Buffer.concat(this._chunks, this._bytesBuffered)
    const total = buffer.length
    this._chunks = []
    this._bytesBuffered = 0

    let offset = 0
    while (total - offset >= HEADER_SIZE) {
      const payloadLen = readUInt24LE(buffer, offset)
      const packetLen = HEADER_SIZE + payloadLen

      if (total - offset < packetLen) break

      const packetOffset = offset + HEADER_SIZE
      const sequenceId = buffer[offset + 3]
      const payload = buffer.subarray(
        packetOffset,
        packetOffset + payloadLen
      )
      offset += packetLen

      if (payloadLen === MAX_PACKET_PAYLOAD_LENGTH) {
        const nextTotal = this._largePacketBytes + payload.length
        if (nextTotal > this._maxTotalSize) {
          throw new Error(
            `Received packet larger than max allowed size (${this._maxTotalSize} bytes)`
          )
        }
        this._largePacketChunks.push(payload)
        this._largePacketBytes = nextTotal
        continue
      }

      let finalPayload = payload
      if (this._largePacketBytes > 0) {
        this._largePacketChunks.push(payload)
        this._largePacketBytes += payload.length

        finalPayload = Buffer.concat(
          this._largePacketChunks,
          this._largePacketBytes
        )
        this._largePacketChunks = []
        this._largePacketBytes = 0
      }

      // Zero-alloc fast path for the internal callback: packet handling is
      // synchronous, so a single reusable envelope is safe. Event listeners
      // may retain references, so they always receive a fresh object.
      if (this._onPacket) {
        const envelope = (this._envelope ??= {
          sequenceId,
          payload: finalPayload
        })
        envelope.sequenceId = sequenceId
        envelope.payload = finalPayload
        this._onPacket(envelope)
      }
      if (this.listenerCount('packet') > 0) {
        this.emit('packet', { sequenceId, payload: finalPayload })
      }
    }

    const remaining = total - offset
    if (remaining > 0) {
      this._chunks = [buffer.subarray(offset)]
      this._bytesBuffered = remaining
    }
  }
}

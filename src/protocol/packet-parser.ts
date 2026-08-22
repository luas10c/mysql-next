import { EventEmitter } from 'node:events'
import { readUInt24LE } from './buffer-reader'

const HEADER_SIZE = 4
const MAX_PACKET_PAYLOAD_LENGTH = 0xffffff
// MySQL protocol hard limit: max_allowed_packet can never exceed 1GB.
// Guarding the accumulated size prevents OOM from hostile/truncated streams.
const DEFAULT_MAX_TOTAL_PACKET_SIZE = 0x40000000
const EMPTY_BUFFER = Buffer.alloc(0)

export interface Packet {
  sequenceId: number
  payload: Buffer
}

export type PacketCallback = (packet: Packet) => void

export class PacketParser extends EventEmitter {
  private _buffer: Buffer = EMPTY_BUFFER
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
    if (this._bytesBuffered === 0) {
      this._buffer = chunk
      this._bytesBuffered = chunk.length
    }
    else {
      const newBuf = Buffer.allocUnsafe(this._bytesBuffered + chunk.length)
      this._buffer.copy(newBuf, 0, 0, this._bytesBuffered)
      chunk.copy(newBuf, this._bytesBuffered)
      this._buffer = newBuf
      this._bytesBuffered = newBuf.length
    }
    this._parse()
  }

  private _parse(): void {
    let offset = 0

    while (this._bytesBuffered - offset >= HEADER_SIZE) {
      const payloadLen = readUInt24LE(this._buffer, offset)
      const packetLen = HEADER_SIZE + payloadLen

      if (this._bytesBuffered - offset < packetLen) break

      const packetOffset = offset + HEADER_SIZE
      const sequenceId = this._buffer[offset + 3]
      const payload = this._buffer.subarray(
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

    if (offset === 0) return

    const remaining = this._bytesBuffered - offset
    if (remaining === 0) {
      this._buffer = EMPTY_BUFFER
      this._bytesBuffered = 0
    }
    else {
      this._buffer = this._buffer.subarray(offset)
      this._bytesBuffered = remaining
    }
  }
}

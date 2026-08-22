import { EventEmitter } from 'node:events'
import { readUInt24LE } from './buffer-reader'

const HEADER_SIZE = 4
const MAX_PACKET_PAYLOAD_LENGTH = 0xffffff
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

  constructor(onPacket?: PacketCallback) {
    super()
    this._onPacket = onPacket
  }

  setOnPacket(callback: PacketCallback | undefined): void {
    this._onPacket = callback
  }

  emit(event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'packet' && this._onPacket && args[0]) {
      this._onPacket(args[0] as Packet)
    }
    return super.emit(event, ...args)
  }

  push(chunk: Buffer): void {
    if (this._bytesBuffered === 0) {
      this._buffer = chunk
      this._bytesBuffered = chunk.length
    } else {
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
        this._largePacketChunks.push(payload)
        this._largePacketBytes += payload.length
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

      const pkt: Packet = { sequenceId, payload: finalPayload }
      if (this._onPacket) {
        this._onPacket(pkt)
      }
      if (this.listenerCount('packet') > 0) {
        this.emit('packet', pkt)
      }
    }

    if (offset === 0) return

    const remaining = this._bytesBuffered - offset
    if (remaining === 0) {
      this._buffer = EMPTY_BUFFER
      this._bytesBuffered = 0
    } else {
      this._buffer = this._buffer.subarray(offset)
      this._bytesBuffered = remaining
    }
  }
}

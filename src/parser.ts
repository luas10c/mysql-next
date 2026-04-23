import { EventEmitter } from 'node:events'
import { MAX_PACKET_PAYLOAD_LENGTH, readUInt24LE } from './buffer'

const HEADER_SIZE = 4
const EMPTY_BUFFER = Buffer.alloc(0)

export class PacketParser extends EventEmitter {
  _buffer: Buffer
  _bytesBuffered: number
  _largePacketChunks: Buffer[]
  _largePacketBytes: number

  constructor() {
    super()
    this._buffer = EMPTY_BUFFER
    this._bytesBuffered = 0
    this._largePacketChunks = []
    this._largePacketBytes = 0
  }

  push(chunk: Buffer) {
    this._buffer =
      this._bytesBuffered === 0
        ? chunk
        : Buffer.concat(
            [this._buffer, chunk],
            this._bytesBuffered + chunk.length
          )
    this._bytesBuffered = this._buffer.length
    this._parse()
  }

  _parse() {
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

      if (this._largePacketBytes > 0) {
        this._largePacketChunks.push(payload)
        this._largePacketBytes += payload.length

        this.emit('packet', {
          sequenceId,
          payload: Buffer.concat(
            this._largePacketChunks,
            this._largePacketBytes
          )
        })

        this._largePacketChunks = []
        this._largePacketBytes = 0
        continue
      }

      this.emit('packet', { sequenceId, payload })
    }

    if (offset === 0) return

    this._buffer =
      offset === this._bytesBuffered
        ? EMPTY_BUFFER
        : this._buffer.subarray(offset)
    this._bytesBuffered = this._buffer.length
  }
}

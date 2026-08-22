import { readLengthEncodedInt } from '../buffer-reader'
import type { OkPacket } from '../../types'

export function decodeOK(payload: Buffer): OkPacket {
  let offset = 1

  const { value: affectedRows, bytesRead: ar } = readLengthEncodedInt(
    payload,
    offset
  )
  offset += ar
  const { value: lastInsertId, bytesRead: li } = readLengthEncodedInt(
    payload,
    offset
  )
  offset += li

  const statusFlags = payload.readUInt16LE(offset)
  offset += 2
  const warnings = payload.readUInt16LE(offset)
  offset += 2
  const message = payload.toString('utf8', offset)

  return {
    affectedRows: (affectedRows ?? 0) as number,
    lastInsertId: (lastInsertId ?? 0) as number,
    statusFlags,
    warnings,
    message
  }
}

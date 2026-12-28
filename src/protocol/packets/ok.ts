import {
  readLengthEncodedBigInt,
  readLengthEncodedInt
} from '../buffer-reader'
import type { OkPacket } from '../../types'

export function decodeOK(payload: Buffer): OkPacket {
  let offset = 1

  const { value: affectedRows, bytesRead: ar } = readLengthEncodedInt(
    payload,
    offset
  )
  offset += ar
  const { value: lastInsertIdBig, bytesRead: li } = readLengthEncodedBigInt(
    payload,
    offset
  )
  offset += li
  const lastInsertId
    = lastInsertIdBig === null
      ? 0
      : lastInsertIdBig <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(lastInsertIdBig)
        : lastInsertIdBig

  const statusFlags = payload.readUInt16LE(offset)
  offset += 2
  const warnings = payload.readUInt16LE(offset)
  offset += 2
  const message = payload.toString('utf8', offset)

  return {
    affectedRows: (affectedRows ?? 0) as number,
    lastInsertId,
    statusFlags,
    warnings,
    message
  }
}

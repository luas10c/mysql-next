import { Commands } from '../utils/constants'

export function buildPingPayload(): Buffer {
  return Buffer.from([Commands.COM_PING])
}

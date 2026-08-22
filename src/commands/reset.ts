import { Commands } from '../utils/constants'

export function buildResetConnectionPayload(): Buffer {
  return Buffer.from([Commands.COM_RESET_CONNECTION])
}

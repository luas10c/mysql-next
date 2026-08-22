import { MySQLError } from '../../errors/mysql-error'

export function decodeERR(payload: Buffer): MySQLError {
  let offset = 1
  const code = payload.readUInt16LE(offset)
  offset += 2

  let sqlState = ''
  if (payload[offset] === 0x23) {
    sqlState = payload.toString('ascii', offset + 1, offset + 6)
    offset += 6
  }

  const message = payload.toString('utf8', offset)
  return new MySQLError(code, sqlState, message)
}

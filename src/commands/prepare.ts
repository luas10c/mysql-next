import { Commands } from '../utils/constants'

export function buildPreparePayload(sql: string): Buffer {
  return Buffer.concat([
    Buffer.from([Commands.COM_STMT_PREPARE]),
    Buffer.from(sql, 'utf8')
  ])
}

export function buildClosePayload(stmtId: number): Buffer {
  const payload = Buffer.alloc(5)
  payload[0] = Commands.COM_STMT_CLOSE
  payload.writeUInt32LE(stmtId, 1)
  return payload
}

import { Commands } from '../utils/constants'

export function buildQueryPayload(sql: string): Buffer {
  const sqlBuf = Buffer.from(sql, 'utf8')
  return Buffer.concat([Buffer.from([Commands.COM_QUERY]), sqlBuf])
}

export function inferCommand(sql: string): string {
  const match = sql.trim().match(/^([a-zA-Z]+)/)
  return (match?.[1] ?? 'unknown').toUpperCase()
}

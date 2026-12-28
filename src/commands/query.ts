import { Commands } from '../utils/constants'

export function buildQueryPayload(sql: string): Buffer {
  const sqlBuf = Buffer.from(sql, 'utf8')
  return Buffer.concat([Buffer.from([Commands.COM_QUERY]), sqlBuf])
}

export function inferCommand(sql: string): string {
  let rest = sql
  for (;;) {
    rest = rest.replace(/^\s+/, '')
    if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/')
      if (end === -1) return 'UNKNOWN'
      rest = rest.slice(end + 2)
      continue
    }
    if (rest.startsWith('--') || rest.startsWith('#')) {
      const end = rest.indexOf('\n')
      if (end === -1) return 'UNKNOWN'
      rest = rest.slice(end + 1)
      continue
    }
    break
  }
  const match = rest.match(/^([a-zA-Z]+)/)
  return (match?.[1] ?? 'unknown').toUpperCase()
}

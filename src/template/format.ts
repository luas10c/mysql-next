import { SqlIdentifier } from './builder'
import type { SqlPrimitive } from '../types'

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function pad4(value: number): string {
  return String(value).padStart(4, '0')
}

function pad3(value: number): string {
  return String(value).padStart(3, '0')
}

export function formatDateTime(value: Date): string {
  if (Number.isNaN(value.getTime())) {
    throw new Error('Invalid Date cannot be used in SQL')
  }

  const fraction = value.getMilliseconds()
  return `${pad4(value.getFullYear())}-${pad2(value.getMonth() + 1)}-${pad2(
    value.getDate()
  )} ${pad2(value.getHours())}:${pad2(value.getMinutes())}:${pad2(
    value.getSeconds()
  )}${fraction ? `.${pad3(fraction)}` : ''}`
}

export type EscapableValue = SqlPrimitive

// Single-pass escaping map covering the full MySQL client character escape set.
// Escaping in one pass avoids allocating intermediate strings per rule and
// closes gaps left by partial escape lists (\\b, \\t, NUL, Ctrl+Z, etc).
const ESCAPE_MAP: Record<string, string> = {
  '\\': '\\\\',
  '\'': '\\\'',
  '"': '\\"',
  '\0': '\\0',
  '\n': '\\n',
  '\r': '\\r',
  '\b': '\\b',
  '\t': '\\t',
  '\x1a': '\\Z'
}

// eslint-disable-next-line no-control-regex -- \x1a (Ctrl+Z) is part of the MySQL escape charset
const ESCAPE_RE = /['"\\\0\n\r\b\t\x1a]/g

export function escapeValue(val: EscapableValue): string {
  if (val === null || val === undefined) return 'NULL'
  if (typeof val === 'boolean') return String(Number(val))
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new Error('Non-finite numbers cannot be used in SQL')
    }
    return String(val)
  }
  if (typeof val === 'bigint') return String(val)
  if (val instanceof Date) return `'${formatDateTime(val)}'`
  if (Buffer.isBuffer(val)) return `X'${val.toString('hex')}'`

  return `'${String(val).replace(ESCAPE_RE, (ch) => ESCAPE_MAP[ch])}'`
}

export function escapeIdentifier(name: string): string {
  return new SqlIdentifier(name).name
}

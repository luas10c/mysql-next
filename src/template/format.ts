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

// Quote/backslash escaping that stays safe even under
// sql_mode=NO_BACKSLASH_ESCAPES: doubling the quote is recognized in
// both modes, and doubling backslashes can never break out of the
// literal (it only changes the stored value under that mode).
const ESCAPE_RE = /\\|'/g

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

  return `'${String(val).replace(ESCAPE_RE, (ch) => ch + ch)}'`
}

export function escapeIdentifier(name: string): string {
  return new SqlIdentifier(name).name
}

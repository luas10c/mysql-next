import { SqlIdentifier } from './builder'
import type { SqlPrimitive } from '../types'

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function pad4(value: number): string {
  return String(value).padStart(4, '0')
}

export function formatDateTime(value: Date): string {
  if (Number.isNaN(value.getTime())) {
    throw new Error('Invalid Date cannot be used in SQL')
  }

  return `${pad4(value.getFullYear())}-${pad2(value.getMonth() + 1)}-${pad2(
    value.getDate()
  )} ${pad2(value.getHours())}:${pad2(value.getMinutes())}:${pad2(
    value.getSeconds()
  )}`
}

export type EscapableValue = SqlPrimitive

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

  return `'${String(val)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\0/g, '\\0')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1a/g, '\\Z')}'`
}

export function escapeIdentifier(name: string): string {
  return new SqlIdentifier(name).name
}

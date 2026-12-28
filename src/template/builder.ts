import type { SqlPrimitive } from '../types'
import { escapeIdentifier } from './format'

export interface ISqlFragment {
  readonly sql: string
  readonly values: SqlPrimitive[]
}

export interface ISqlIdentifier {
  readonly name: string
}

const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_$.]*$/
const SAFE_IDENTIFIER_PART_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/

export class SqlFragment implements ISqlFragment {
  readonly sql: string
  readonly values: SqlPrimitive[]

  constructor(sql: string, values: SqlPrimitive[]) {
    this.sql = sql
    this.values = values
  }
}

export class SqlIdentifier implements ISqlIdentifier {
  readonly name: string

  constructor(raw: string) {
    // Reject (never silently sanitize) identifiers containing quote characters.
    if (raw.includes('`')) {
      throw new Error(`Unsafe SQL identifier: ${raw}`)
    }

    if (!SAFE_IDENTIFIER_RE.test(raw)) {
      throw new Error(`Unsafe SQL identifier: ${raw}`)
    }

    const parts = raw.split('.')
    const escapedParts: string[] = []

    for (const part of parts) {
      if (!SAFE_IDENTIFIER_PART_RE.test(part)) {
        throw new Error(`Unsafe SQL identifier: ${raw}`)
      }

      escapedParts.push(`\`${part}\``)
    }

    this.name = escapedParts.join('.')
  }
}

function normalizeValue(val: unknown): SqlPrimitive {
  if (val === undefined) return null
  if (val instanceof Date) return val
  if (Buffer.isBuffer(val)) return val
  if (Array.isArray(val)) {
    throw new TypeError(
      'Array values are not accepted as a single parameter; '
      + 'wrap explicit lists with sql([...]) to expand them'
    )
  }
  if (typeof val === 'object' && val !== null) return JSON.stringify(val)
  return val as SqlPrimitive
}

export type TemplateInterpolation =
  | SqlPrimitive
  | SqlFragment
  | SqlIdentifier
  | Record<string, SqlPrimitive>

export interface BuiltQuery {
  text: string
  values: SqlPrimitive[]
}

export function buildQuery(
  strings: TemplateStringsArray,
  ...interpolations: TemplateInterpolation[]
): BuiltQuery {
  let text = ''
  const values: SqlPrimitive[] = []

  for (let i = 0; i < strings.length; i++) {
    text += strings[i]

    if (i < interpolations.length) {
      const val = interpolations[i]

      if (val instanceof SqlFragment) {
        const fragSql = val.sql
        const isListFragment = /^\s*\([\s?,]*\)\s*$/.test(fragSql)
          || fragSql.trim() === '(NULL)'
        if (isListFragment) {
          if (/(?:!=|<>)\s*$/.test(text)) {
            text = text.replace(/\s*(?:!=|<>)\s*$/, ' NOT IN ')
          }
          else if (/(?:>=|<=|>|<)\s*$/.test(text)) {
            throw new Error(
              'A list fragment cannot follow a comparison operator '
              + 'other than = or !=; use NOT IN or a scalar value'
            )
          }
          else if (/=\s*$/.test(text)) {
            text = text.replace(/=\s*$/, 'IN ')
          }
        }
        text += fragSql
        values.push(...val.values)
      }
      else if (val instanceof SqlIdentifier) {
        text += val.name
      }
      else if (Array.isArray(val)) {
        // Security: never expand a bare array into IN (...). Unvalidated
        // input (e.g. decoded JSON) could otherwise smuggle extra
        // comparison guesses into a single-value placeholder.
        throw new TypeError(
          'Array values are not accepted as a single parameter; '
          + 'wrap explicit lists with sql([...]) to expand them'
        )
      }
      else {
        text += '?'
        values.push(normalizeValue(val))
      }
    }
  }

  return { text: text.trim(), values }
}

export interface SqlHelper {
  (obj: Record<string, SqlPrimitive>): SqlFragment
  (obj: Record<string, SqlPrimitive>, mode: 'update'): SqlFragment
  (arr: SqlPrimitive[]): SqlFragment
  identifier: (name: string) => SqlIdentifier
  unsafe: (rawSql: string) => SqlFragment
  fragment: (
    strings: TemplateStringsArray,
    ...args: TemplateInterpolation[]
  ) => SqlFragment
}

export function createSqlHelper(executeFn: unknown): SqlHelper {
  void executeFn

  function sqlHelper(
    obj: Record<string, SqlPrimitive> | SqlPrimitive[],
    mode?: 'update'
  ): SqlFragment {
    if (Array.isArray(obj)) {
      if (obj.length === 0) return new SqlFragment('(NULL)', [])

      return new SqlFragment(
        `(${obj.map(() => '?').join(', ')})`,
        obj.map(normalizeValue)
      )
    }

    if (typeof obj === 'object' && obj !== null) {
      const keys = Object.keys(obj)
      if (keys.length === 0) throw new Error('Empty object passed to sql()')

      if (mode === 'update') {
        const parts = keys.map((k) => `${escapeIdentifier(k)} = ?`).join(', ')
        return new SqlFragment(
          parts,
          keys.map((k) => normalizeValue(obj[k]))
        )
      }

      const cols = keys.map((k) => escapeIdentifier(k)).join(', ')
      const placeholders = keys.map(() => '?').join(', ')
      return new SqlFragment(
        `(${cols}) VALUES (${placeholders})`,
        keys.map((k) => normalizeValue(obj[k]))
      )
    }

    throw new TypeError('sql() expects an object or array')
  }

  sqlHelper.identifier = (name: string): SqlIdentifier =>
    new SqlIdentifier(name)

  sqlHelper.unsafe = (rawSql: string): SqlFragment => {
    return new SqlFragment(rawSql, [])
  }

  sqlHelper.fragment = (
    strings: TemplateStringsArray,
    ...args: TemplateInterpolation[]
  ): SqlFragment => {
    const { text, values } = buildQuery(strings, ...args)
    return new SqlFragment(text, values)
  }

  return sqlHelper as SqlHelper
}

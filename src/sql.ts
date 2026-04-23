export type SqlPrimitive =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | Date
  | Buffer

export interface ISqlFragment {
  readonly sql: string
  readonly values: SqlPrimitive[]
}

export interface ISqlIdentifier {
  readonly name: string
}

const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_$.]*$/
const SAFE_IDENTIFIER_PART_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function pad4(value: number): string {
  return String(value).padStart(4, '0')
}

export function formatDateTime(value: Date): string {
  if (Number.isNaN(value.getTime()))
    throw new Error('Invalid Date cannot be used in SQL')

  return `${pad4(value.getFullYear())}-${pad2(value.getMonth() + 1)}-${pad2(
    value.getDate()
  )} ${pad2(value.getHours())}:${pad2(value.getMinutes())}:${pad2(
    value.getSeconds()
  )}`
}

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
    const clean = raw.replace(/`/g, '')
    if (!SAFE_IDENTIFIER_RE.test(clean))
      throw new Error(`Unsafe SQL identifier: ${raw}`)

    const parts = clean.split('.')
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
  if (typeof val === 'object' && val !== null) return JSON.stringify(val)
  return val as SqlPrimitive
}

export type EscapableValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | Date
  | Buffer

// Prefer bound parameters instead of using escapeValue() for dynamic input.
export function escapeValue(val: EscapableValue): string {
  if (val === null || val === undefined) return 'NULL'
  if (typeof val === 'boolean') return String(Number(val))
  if (typeof val === 'number') {
    if (!isFinite(val))
      throw new Error('Non-finite numbers cannot be used in SQL')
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

export type TemplateInterpolation =
  | SqlPrimitive
  | SqlFragment
  | SqlIdentifier
  | SqlPrimitive[]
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
        // Treat "= ${sql([..])}" as an IN list to keep common dynamic filters concise.
        if (/^\s*\([\s?,]*\)\s*$/.test(fragSql) && /=\s*$/.test(text)) {
          text = text.replace(/=\s*$/, 'IN ')
        }
        text += fragSql
        values.push(...val.values)
      } else if (val instanceof SqlIdentifier) {
        text += val.name
      } else if (Array.isArray(val)) {
        // Arrays automatically expand to "(?, ?, ...)" and switch trailing "=" to "IN".
        if (/=\s*$/.test(text)) {
          text = text.replace(/=\s*$/, 'IN ')
        }
        if (val.length === 0) {
          text += '(NULL)'
          continue
        }
        text += `(${val.map(() => '?').join(', ')})`
        values.push(...val.map(normalizeValue))
      } else {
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
  // Inserts trusted SQL as-is. Never pass user input here.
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
    console.warn('sql.unsafe() used — ensure this value is safe!')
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

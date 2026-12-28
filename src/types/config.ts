import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls'

export interface ColumnInfo {
  name: string
  nameAlias: string
  table: string
  tableAlias: string
  schema: string
  catalog: string
  columnType: number
  columnLength: number
  charsetNr: number
  flags: number
  decimals: number
}

export type MysqlTypeParser = (raw: string, column: ColumnInfo) => unknown

export interface MysqlTypeParsers {
  decimal?: MysqlTypeParser
  newdecimal?: MysqlTypeParser
}

export type SslOptions = boolean | TlsConnectionOptions

/** How LONGLONG (BIGINT) values are returned in both protocols:
 * `safe` (default) returns number within the safe-integer range and
 * bigint outside it; `bigint` always returns bigint; `number` always
 * returns number (possibly losing precision). */
export type BigIntMode = 'safe' | 'bigint' | 'number'

export interface ConnectionOptions {
  host?: string
  port?: number
  socketPath?: string
  user?: string
  password?: string | (() => string | Promise<string>)
  database?: string
  connectTimeout?: number
  ssl?: SslOptions
  types?: MysqlTypeParsers
  prepare?: boolean
  maxStatements?: number
  bigintMode?: BigIntMode
  /** Return DATE/DATETIME/TIMESTAMP values as strings instead of Date. */
  dateStrings?: boolean
  /** Interpret datetime values in this zone: 'UTC', '+HH:MM' or '-HH:MM'. */
  timezone?: string
  /** Reject (and destroy the connection) when a result exceeds this many rows. */
  maxRows?: number
  /** Default per-query timeout in milliseconds. */
  queryTimeout?: number
  /** Enable TCP keepalive with this initial delay in ms (default 10000). */
  keepAlive?: number | false
  /** Return rows as arrays instead of objects (avoids duplicate-column
   * overwrites). */
  rowsAsArray?: boolean
}

export interface PoolOptions extends ConnectionOptions {
  max?: number
  idleTimeout?: number
  acquireTimeout?: number
  /** Max time pool.end() waits for in-flight queries before destroying. */
  drainTimeout?: number
  /**
   * Runs COM_RESET_CONNECTION on every release, guaranteeing each borrower a
   * clean session (user vars, temp state and prepared statements are wiped).
   * Costs one extra round trip per release. Defaults to `false` for parity
   * with mainstream drivers; enable for multi-tenant/shared-pool scenarios.
   */
  resetOnRelease?: boolean
}

export type SqlPrimitive =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | Date
  | Buffer

export interface QueryOptions {
  signal?: AbortSignal
  timeout?: number
}

export interface OkPacket {
  affectedRows: number
  /** number within the safe-integer range, bigint above it. */
  lastInsertId: number | bigint
  statusFlags: number
  warnings: number
  message: string
}

export interface QueryRows<T = Record<string, unknown>> extends Array<T> {
  columns: ColumnInfo[]
  count: number
}

export type SelectResult<T = Record<string, unknown>> = QueryRows<T>

export interface CommandResult<TCommand extends string = string>
  extends OkPacket {
  count: number
  command: TCommand
}

export type InsertResult = CommandResult<'INSERT'>
export type UpdateResult = CommandResult<'UPDATE'>
export type DeleteResult = CommandResult<'DELETE'>

export type QueryResult<T = Record<string, unknown>> =
  | QueryRows<T>
  | CommandResult

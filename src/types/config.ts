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

export interface OkPacket {
  affectedRows: number
  lastInsertId: number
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

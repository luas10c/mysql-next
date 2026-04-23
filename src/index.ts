import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls'
import type { MysqlTypeParsers } from './packets'
import {
  Connection,
  type QueryResult,
  type QueryRows,
  type CommandResult,
  type SelectResult,
  type InsertResult,
  type UpdateResult,
  type DeleteResult
} from './connection'
import { MySQLError } from './error'
import { Pool, type PoolEvents } from './pool'
import {
  buildQuery,
  createSqlHelper,
  type SqlHelper,
  type TemplateInterpolation,
  type SqlFragment
} from './sql'
import {
  withTransaction,
  withSavepoint,
  openTransaction,
  type TxHandle
} from './transaction'

export type { SqlHelper } from './sql'
export { escapeValue, escapeIdentifier } from './sql'
export {
  Connection,
  Pool,
  MySQLError,
  buildQuery,
  withTransaction,
  withSavepoint,
  openTransaction
}
export type { TxHandle }
export type {
  QueryResult,
  QueryRows,
  SelectResult,
  CommandResult,
  InsertResult,
  UpdateResult,
  DeleteResult
}
export type SslOptions = boolean | TlsConnectionOptions
export type { MysqlTypeParser, MysqlTypeParsers } from './packets'

export interface ConnectionOptions {
  host?: string
  port?: number
  socketPath?: string
  user?: string
  // A function is resolved lazily when a new connection is opened.
  password?: string | (() => string | Promise<string>)
  database?: string
  connectTimeout?: number
  ssl?: SslOptions
  types?: MysqlTypeParsers
  // When enabled, parameterized queries use server-side prepared statements.
  prepare?: boolean
  // Limits the number of cached prepared statements per connection.
  maxStatements?: number
}

export interface PoolOptions extends ConnectionOptions {
  max?: number
  idleTimeout?: number
  acquireTimeout?: number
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

export interface PoolStats {
  total: number
  idle: number
  waiting: number
}

export interface TxSql extends BoundSql, TxHandle {}

export interface BoundSql extends SqlHelper {
  <TResult = SelectResult>(
    strings: TemplateStringsArray,
    ...values: TemplateInterpolation[]
  ): Promise<TResult>

  begin<T>(fn: (tx: BoundSql) => Promise<T>): Promise<T>
  savepoint<T>(name: string, fn: () => Promise<T>): Promise<T>
  ping(): Promise<void>
}

export interface ReservedSql extends BoundSql {
  // Returns the reserved connection to the pool after resetting its session.
  release(): void
  // Alias for release() to match common resource cleanup patterns.
  end(): void
}

export interface Sql extends SqlHelper {
  <TResult = SelectResult>(
    strings: TemplateStringsArray,
    ...values: TemplateInterpolation[]
  ): Promise<TResult>

  begin<T>(fn: (tx: BoundSql) => Promise<T>): Promise<T>
  begin(): Promise<TxSql>
  // Reserves one pooled connection until release() or end() is called.
  reserve(): Promise<ReservedSql>
  readonly connections: PoolStats
  end(): Promise<void>
  destroy(): void
  // Opens a dedicated connection that is not returned to the pool.
  connect(): Promise<BoundSql & { end(): Promise<void>; destroy(): void }>

  on<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]): this
  off<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]): this
  once<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]): this
}

function isTaggedTemplate(val: unknown): val is TemplateStringsArray {
  return Array.isArray(val) && Object.prototype.hasOwnProperty.call(val, 'raw')
}

function createBoundSql(conn: Connection, helper: SqlHelper): BoundSql {
  // Rebinds the SQL helper API to a specific connection or transaction scope.
  function execute<TResult = SelectResult>(
    strings: TemplateStringsArray,
    ...interpolations: TemplateInterpolation[]
  ): Promise<TResult>
  function execute(
    obj: Record<string, SqlPrimitive>,
    mode?: 'update'
  ): SqlFragment
  function execute(arr: SqlPrimitive[]): SqlFragment
  function execute(
    stringsOrObj:
      | TemplateStringsArray
      | Record<string, SqlPrimitive>
      | SqlPrimitive[],
    ...rest: unknown[]
  ): Promise<unknown> | SqlFragment {
    if (isTaggedTemplate(stringsOrObj)) {
      const { text, values } = buildQuery(
        stringsOrObj,
        ...(rest as TemplateInterpolation[])
      )
      return conn.query(text, values as SqlPrimitive[])
    }
    if (rest[0] === 'update')
      return helper(stringsOrObj as Record<string, SqlPrimitive>, 'update')
    if (Array.isArray(stringsOrObj))
      return helper(stringsOrObj as SqlPrimitive[])
    return helper(stringsOrObj as Record<string, SqlPrimitive>)
  }

  return Object.assign(execute, {
    ...helper,
    identifier: helper.identifier,
    unsafe: helper.unsafe,
    fragment: helper.fragment,

    begin<T>(fn: (tx: BoundSql) => Promise<T>): Promise<T> {
      return withTransaction(conn, (c) =>
        fn(createBoundSql(c as Connection, helper))
      )
    },

    savepoint<T>(name: string, fn: () => Promise<T>): Promise<T> {
      return withSavepoint(conn, name, fn)
    },

    ping(): Promise<void> {
      return conn.ping()
    }
  }) as BoundSql
}

export function parseConnectionString(url: string): ConnectionOptions {
  const parsed = new URL(url)

  if (parsed.protocol !== 'mysql:') {
    throw new Error(
      `Unsupported protocol: ${parsed.protocol} (expected mysql:)`
    )
  }

  const options: ConnectionOptions = {}

  if (parsed.hostname) options.host = decodeURIComponent(parsed.hostname)
  if (parsed.port) options.port = parseInt(parsed.port, 10)
  if (parsed.username) options.user = decodeURIComponent(parsed.username)
  if (parsed.password) options.password = decodeURIComponent(parsed.password)

  const socketPath = parsed.searchParams.get('socketPath')
  if (socketPath) options.socketPath = decodeURIComponent(socketPath)

  const db = parsed.pathname.replace(/^\//, '')
  if (db) options.database = decodeURIComponent(db)

  const ct = parsed.searchParams.get('connectTimeout')
  if (ct) options.connectTimeout = parseInt(ct, 10)

  const ssl = parsed.searchParams.get('ssl')
  if (ssl === 'true') options.ssl = true
  if (ssl === 'false') options.ssl = false

  const rejectUnauthorized = parsed.searchParams.get('rejectUnauthorized')
  if (rejectUnauthorized === 'false') {
    options.ssl = {
      ...(options.ssl as TlsConnectionOptions | undefined),
      rejectUnauthorized: false
    }
  }

  return options
}

function resolveOptions(
  optionsOrUrl: PoolOptions | string,
  overrides: PoolOptions
): PoolOptions {
  if (typeof optionsOrUrl === 'string') {
    return {
      ...parseConnectionString(optionsOrUrl),
      ...overrides
    }
  }

  return {
    ...optionsOrUrl,
    ...overrides
  }
}

function mysql(): Sql
function mysql(options: PoolOptions): Sql
function mysql(connectionString: string, options?: PoolOptions): Sql
function mysql(
  optionsOrUrl: PoolOptions | string = {},
  options: PoolOptions = {}
): Sql {
  const resolved: PoolOptions = resolveOptions(optionsOrUrl, options)
  const pool = new Pool(resolved)
  const helper = createSqlHelper(null)
  const directConnections = new Set<Connection>()

  function execute(
    strings: TemplateStringsArray,
    ...interpolations: TemplateInterpolation[]
  ): Promise<QueryResult>
  function execute<TResult = SelectResult>(
    strings: TemplateStringsArray,
    ...interpolations: TemplateInterpolation[]
  ): Promise<TResult>
  function execute(
    obj: Record<string, SqlPrimitive>,
    mode?: 'update'
  ): SqlFragment
  function execute(arr: SqlPrimitive[]): SqlFragment
  function execute(
    stringsOrObj:
      | TemplateStringsArray
      | Record<string, SqlPrimitive>
      | SqlPrimitive[],
    ...rest: unknown[]
  ): Promise<unknown> | SqlFragment {
    if (isTaggedTemplate(stringsOrObj)) {
      const { text, values } = buildQuery(
        stringsOrObj,
        ...(rest as TemplateInterpolation[])
      )
      return pool.query(text, values as SqlPrimitive[])
    }
    if (rest[0] === 'update')
      return helper(stringsOrObj as Record<string, SqlPrimitive>, 'update')
    if (Array.isArray(stringsOrObj))
      return helper(stringsOrObj as SqlPrimitive[])
    return helper(stringsOrObj as Record<string, SqlPrimitive>)
  }

  const sql: Sql = Object.assign(execute, {
    ...helper,
    identifier: helper.identifier,
    unsafe: helper.unsafe,
    fragment: helper.fragment,

    async begin<T>(fn?: (tx: BoundSql) => Promise<T>): Promise<T | TxSql> {
      if (fn) {
        return pool.withConnection((conn) =>
          withTransaction(conn, (c) =>
            fn(createBoundSql(c as Connection, helper))
          )
        )
      }
      return pool.acquire().then(async (conn) => {
        const handle = await openTransaction(conn, () => pool.release(conn))
        const bound = createBoundSql(conn, helper)
        return Object.assign(bound, {
          commit: () => handle.commit(),
          rollback: () => handle.rollback()
        }) as TxSql
      })
    },

    async reserve(): Promise<ReservedSql> {
      const conn = await pool.acquire()
      const bound = createBoundSql(conn, helper)
      const reserved = Object.assign(bound, {
        release(): void {
          pool.release(conn)
        },
        end(): void {
          pool.release(conn)
        }
      }) as ReservedSql
      return reserved
    },

    get connections(): PoolStats {
      return {
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount
      }
    },

    end(): Promise<void> {
      const direct = [...directConnections]
      directConnections.clear()

      return Promise.all([
        pool.end(),
        ...direct.map((conn) => conn.end())
      ]).then(() => undefined)
    },

    destroy(): void {
      for (const conn of directConnections) conn.destroy()
      directConnections.clear()
      pool.destroy()
    },

    on<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]) {
      pool.on(event, listener)
      return sql
    },

    off<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]) {
      pool.off(event, listener)
      return sql
    },

    once<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]) {
      pool.once(event, listener)
      return sql
    },

    async connect(): Promise<
      BoundSql & { end(): Promise<void>; destroy(): void }
    > {
      const conn = new Connection(resolved as ConnectionOptions)
      await conn.connect()
      directConnections.add(conn)

      const onQuery = (event: Parameters<PoolEvents['query']>[0]) => {
        pool.emit('query', event)
      }

      const onError = (error: Error) => {
        pool.emit('error', error)
      }

      const cleanup = () => {
        conn.off('query', onQuery)
        conn.off('error', onError)
        directConnections.delete(conn)
      }

      conn.on('query', onQuery)
      conn.on('error', onError)

      conn.once('close', () => {
        cleanup()
      })

      const bound = createBoundSql(conn, helper)
      return Object.assign(bound, {
        end(): Promise<void> {
          cleanup()
          return conn.end()
        },
        destroy(): void {
          cleanup()
          conn.destroy()
        }
      })
    }
  }) as Sql

  return sql
}

export default mysql
export { mysql }

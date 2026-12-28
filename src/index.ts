import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls'
import { Connection } from './connection/connection'
import { MySQLError } from './errors/mysql-error'
import { Pool } from './pool/pool'
import type { PoolEvents } from './types'
import {
  buildQuery,
  createSqlHelper,
  type SqlHelper,
  type TemplateInterpolation,
  type SqlFragment
} from './template/builder'
import {
  withTransaction,
  withSavepoint,
  openTransaction,
  type TxHandle
} from './pool/transaction'
import type {
  ConnectionOptions,
  PoolOptions,
  PoolStats,
  QueryResult,
  QueryRows,
  CommandResult,
  SelectResult,
  InsertResult,
  UpdateResult,
  DeleteResult,
  SqlPrimitive
} from './types'

import {
  parseConnectionString,
  resolvePoolOptions
} from './utils/connection-string'
export { parseConnectionString }
export { escapeValue, escapeIdentifier } from './template/format'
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
export type {
  MysqlTypeParser,
  MysqlTypeParsers,
  ConnectionOptions,
  PoolOptions,
  PoolStats,
  SqlPrimitive,
  ColumnInfo,
  QueryOptions,
  BigIntMode
} from './types'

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
  release(): void
  end(): void
}

export interface Sql extends SqlHelper {
  <TResult = SelectResult>(
    strings: TemplateStringsArray,
    ...values: TemplateInterpolation[]
  ): Promise<TResult>

  begin<T>(fn: (tx: BoundSql) => Promise<T>): Promise<T>
  begin(): Promise<TxSql>
  reserve(): Promise<ReservedSql>
  readonly connections: PoolStats
  end(): Promise<void>
  destroy(): void
  connect(): Promise<BoundSql & { end(): Promise<void>, destroy(): void }>

  on<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]): this
  off<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]): this
  once<K extends keyof PoolEvents>(event: K, listener: PoolEvents[K]): this
}

function isTaggedTemplate(val: unknown): val is TemplateStringsArray {
  return Array.isArray(val) && Object.prototype.hasOwnProperty.call(val, 'raw')
}

interface BoundSqlState {
  assertActive?: () => void
  txDepth: number
  savepointCounter: number
}

function createBoundSql(
  conn: Connection,
  helper: SqlHelper,
  state: BoundSqlState = { txDepth: 0, savepointCounter: 0 }
): BoundSql {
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
      try {
        state.assertActive?.()
      }
      catch (err) {
        return Promise.reject(err)
      }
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
      try {
        state.assertActive?.()
      }
      catch (err) {
        return Promise.reject(err)
      }
      if (state.txDepth > 0) {
        // Nested begin: a second START TRANSACTION would silently commit
        // the outer transaction, so use a savepoint instead.
        const name = `nested_${state.txDepth}_${state.savepointCounter++}`
        return withSavepoint(conn, name, async () => {
          state.txDepth++
          try {
            return await fn(createBoundSql(conn, helper, state))
          }
          finally {
            state.txDepth--
          }
        })
      }
      return withTransaction(conn, async (c) => {
        state.txDepth = 1
        try {
          return await fn(createBoundSql(c as Connection, helper, state))
        }
        finally {
          state.txDepth = 0
        }
      })
    },

    savepoint<T>(name: string, fn: () => Promise<T>): Promise<T> {
      return withSavepoint(conn, name, fn)
    },

    ping(): Promise<void> {
      try {
        state.assertActive?.()
      }
      catch (err) {
        return Promise.reject(err)
      }
      return conn.ping()
    }
  }) as BoundSql
}

function mysql(): Sql
function mysql(options: PoolOptions): Sql
function mysql(connectionString: string, options?: PoolOptions): Sql
function mysql(
  optionsOrUrl: PoolOptions | string = {},
  options: PoolOptions = {}
): Sql {
  const resolved: PoolOptions = resolvePoolOptions(optionsOrUrl, options)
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
        let finished = false
        const state: BoundSqlState = {
          txDepth: 0,
          savepointCounter: 0,
          assertActive: () => {
            if (finished) {
              throw new Error('Transaction already committed or rolled back')
            }
          }
        }
        try {
          return await pool.withConnection(async (conn: Connection) => {
            state.txDepth = 1
            try {
              return await withTransaction(conn, (c) =>
                fn(createBoundSql(c as Connection, helper, state)))
            }
            finally {
              state.txDepth = 0
            }
          })
        }
        finally {
          finished = true
        }
      }
      const conn = await pool.acquire()
      let finished = false
      const state: BoundSqlState = {
        txDepth: 1,
        savepointCounter: 0,
        assertActive: () => {
          if (finished) {
            throw new Error('Transaction already committed or rolled back')
          }
        }
      }
      const handle = await openTransaction(conn, () => pool.release(conn))
      const bound = createBoundSql(conn, helper, state)
      return Object.assign(bound, {
        async commit(): Promise<void> {
          try {
            await handle.commit()
          }
          finally {
            finished = true
          }
        },
        async rollback(): Promise<void> {
          try {
            await handle.rollback()
          }
          finally {
            finished = true
          }
        }
      }) as TxSql
    },

    async reserve(): Promise<ReservedSql> {
      const conn = await pool.acquire()
      let released = false
      const state: BoundSqlState = {
        txDepth: 0,
        savepointCounter: 0,
        assertActive: () => {
          if (released) {
            throw new Error('Connection handle already released')
          }
        }
      }
      const bound = createBoundSql(conn, helper, state)
      const doRelease = (): void => {
        if (released) return
        released = true
        pool.release(conn)
      }
      const reserved = Object.assign(bound, {
        release(): void {
          doRelease()
        },
        end(): void {
          doRelease()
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
      BoundSql & { end(): Promise<void>, destroy(): void }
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

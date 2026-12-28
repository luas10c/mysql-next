import type { Connection } from '../connection/connection'

const SAVEPOINT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function validateSavepointName(name: string): string {
  if (!SAVEPOINT_NAME_RE.test(name)) {
    throw new Error(`Unsafe savepoint name: ${name}`)
  }
  return `sp_${name}`
}

function destroyConnection(connection: Connection): void {
  try {
    connection.destroy?.()
  }
  catch {
    // ignore: the connection is already unusable
  }
}

export type FunctionWithArgs<T> = (connection: Connection) => Promise<T>
export type FunctionWithoutArgs<T> = () => Promise<T>

export async function withTransaction<T>(
  connection: Connection,
  fn: FunctionWithArgs<T>
): Promise<T> {
  await connection.query('START TRANSACTION')
  try {
    const result = await fn(connection)
    await connection.query('COMMIT')
    return result
  }
  catch (err) {
    try {
      await connection.query('ROLLBACK')
    }
    catch {
      // The session state is unknown after a failed rollback; the
      // connection must not return to the pool.
      destroyConnection(connection)
    }
    throw err
  }
}

export interface TxHandle {
  commit(): Promise<void>
  rollback(): Promise<void>
}

export async function openTransaction(
  connection: Connection,
  release: () => void
): Promise<TxHandle> {
  try {
    await connection.query('START TRANSACTION')
  }
  catch (err) {
    release()
    throw err
  }

  let done = false

  function guard() {
    if (done) throw new Error('Transaction already committed or rolled back')
    done = true
  }

  return {
    async commit() {
      guard()
      try {
        await connection.query('COMMIT')
      }
      catch (err) {
        destroyConnection(connection)
        throw err
      }
      finally {
        release()
      }
    },

    async rollback() {
      guard()
      try {
        await connection.query('ROLLBACK')
      }
      catch {
        destroyConnection(connection)
      }
      finally {
        release()
      }
    }
  }
}

export async function withSavepoint<T>(
  connection: Connection,
  name: string,
  fn: FunctionWithoutArgs<T>
): Promise<T> {
  const sp = validateSavepointName(name)
  await connection.query(`SAVEPOINT ${sp}`)
  try {
    const result = await fn()
    await connection.query(`RELEASE SAVEPOINT ${sp}`)
    return result
  }
  catch (err) {
    try {
      await connection.query(`ROLLBACK TO SAVEPOINT ${sp}`)
    }
    catch {
      destroyConnection(connection)
    }
    throw err
  }
}

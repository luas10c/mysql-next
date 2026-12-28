import { jest, describe, it, expect } from '@jest/globals'
import { openTransaction, withSavepoint, withTransaction } from '#/pool/transaction'
import type { Connection } from '#/connection/connection'

interface QueryMockConnection {
  query: jest.Mock<(sql: string) => Promise<unknown>>
}

describe('transaction helpers', () => {
  it('commits successful transactions and rolls back failures', async () => {
    const connection = {
      query: jest.fn(async () => undefined)
    } as unknown as QueryMockConnection

    const result = await withTransaction(
      connection as unknown as Connection,
      async () => 'ok'
    )
    expect(result).toBe('ok')
    expect(connection.query).toHaveBeenNthCalledWith(1, 'START TRANSACTION')
    expect(connection.query).toHaveBeenNthCalledWith(2, 'COMMIT')

    connection.query.mockReset()
    connection.query.mockImplementation(async (sql: string) => {
      if (sql === 'START TRANSACTION' || sql === 'ROLLBACK') return undefined
      throw new Error('boom')
    })

    await expect(
      withTransaction(connection as unknown as Connection, async () =>
        connection.query('FAIL'))
    ).rejects.toThrow('boom')
    expect(connection.query).toHaveBeenNthCalledWith(1, 'START TRANSACTION')
    expect(connection.query).toHaveBeenLastCalledWith('ROLLBACK')
  })

  it('opens manual transactions with guarded commit and rollback', async () => {
    const release = jest.fn()
    const connection = {
      query: jest.fn(async () => undefined)
    } as unknown as QueryMockConnection

    const tx = await openTransaction(
      connection as unknown as Connection,
      release
    )
    await tx.commit()
    expect(connection.query).toHaveBeenNthCalledWith(1, 'START TRANSACTION')
    expect(connection.query).toHaveBeenNthCalledWith(2, 'COMMIT')
    expect(release).toHaveBeenCalledTimes(1)
    await expect(tx.rollback()).rejects.toThrow(
      'Transaction already committed or rolled back'
    )

    connection.query.mockReset()
    release.mockReset()
    connection.query.mockImplementation(async (sql: string) => {
      if (sql === 'ROLLBACK') throw new Error('rollback failed')
      return undefined
    })
    const tx2 = await openTransaction(
      connection as unknown as Connection,
      release
    )
    await tx2.rollback()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('handles savepoints and validates names', async () => {
    const connection = {
      query: jest.fn(async () => undefined)
    } as unknown as QueryMockConnection
    const result = await withSavepoint(
      connection as unknown as Connection,
      'step1',
      async () => 'ok'
    )
    expect(result).toBe('ok')
    expect(connection.query).toHaveBeenNthCalledWith(1, 'SAVEPOINT sp_step1')
    expect(connection.query).toHaveBeenNthCalledWith(
      2,
      'RELEASE SAVEPOINT sp_step1'
    )

    connection.query.mockReset()
    connection.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith('ROLLBACK TO SAVEPOINT')) throw new Error('ignore')
      return undefined
    })
    await expect(
      withSavepoint(connection as unknown as Connection, 'step1', async () =>
        Promise.reject(new Error('boom')))
    ).rejects.toThrow('boom')

    await expect(
      withSavepoint(
        connection as unknown as Connection,
        'bad-name',
        async () => 'x'
      )
    ).rejects.toThrow('Unsafe savepoint name: bad-name')
  })

  it('destroys the connection when rollback or commit fails (S6)', async () => {
    const destroy = jest.fn()
    const failing = {
      query: jest.fn(async (sql: string) => {
        if (sql === 'ROLLBACK') throw new Error('rollback failed')
        if (sql === 'FAIL') throw new Error('boom')
        return undefined
      }),
      destroy
    }
    await expect(
      withTransaction(
        failing as unknown as Connection,
        async () => failing.query('FAIL')
      )
    ).rejects.toThrow('boom')
    expect(destroy).toHaveBeenCalledTimes(1)

    const release = jest.fn()
    const startFails = {
      query: jest.fn(async () => {
        throw new Error('cannot start')
      }),
      destroy: jest.fn()
    }
    await expect(
      openTransaction(startFails as unknown as Connection, release)
    ).rejects.toThrow('cannot start')
    expect(release).toHaveBeenCalledTimes(1)

    destroy.mockClear()
    const commitFails = {
      query: jest.fn(async (sql: string) => {
        if (sql === 'COMMIT') throw new Error('commit failed')
        return undefined
      }),
      destroy
    }
    const tx = await openTransaction(
      commitFails as unknown as Connection,
      release
    )
    await expect(tx.commit()).rejects.toThrow('commit failed')
    expect(destroy).toHaveBeenCalledTimes(1)
  })
})

import {
  beforeAll,
  afterAll,
  beforeEach,
  describe,
  it,
  expect
} from '@jest/globals'

import mysql, { type Sql } from '#/index'

const databaseUrl = process.env.DATABASE_URL as string
const INTEGRATION_TABLE = 'test'

describe('mysql integration', () => {
  let sql: Sql

  beforeAll(() => {
    sql = mysql(databaseUrl, { max: 1, prepare: true })
  })

  beforeEach(async () => {
    await sql`TRUNCATE TABLE ${sql.identifier(INTEGRATION_TABLE)}`
  })

  afterAll(async () => {
    await sql.end()
  })

  it('connects and runs a simple query through a direct connection', async () => {
    const conn = await sql.connect()

    try {
      const rows = await conn<{ value: number }[]>`SELECT 1 AS value`
      expect(rows[0]?.value).toBe(1)
    }
    finally {
      await conn.end()
    }
  })

  it('reuses pooled connections after release', async () => {
    const first = await sql.reserve()
    const firstRows = await first<
      { id: number }[]
    >`SELECT CONNECTION_ID() AS id`
    first.release()

    const second = await sql.reserve()

    try {
      const secondRows = await second<
        { id: number }[]
      >`SELECT CONNECTION_ID() AS id`
      expect(secondRows[0]?.id).toBe(firstRows[0]?.id)
    }
    finally {
      second.release()
    }
  })

  it('resets session state before reusing a pooled connection', async () => {
    const resetPool = mysql(databaseUrl, {
      max: 1,
      prepare: true,
      resetOnRelease: true
    })

    try {
      const first = await resetPool.reserve()

      await first`SET @integration_flag = 'stale'`
      first.release()

      const second = await resetPool.reserve()

      try {
        const rows = await second<{ integration_flag: string | null }[]>`
          SELECT @integration_flag AS integration_flag
        `

        expect(rows[0]?.integration_flag).toBeNull()
      }
      finally {
        second.release()
      }
    }
    finally {
      await resetPool.end()
    }
  })

  it('uses prepared statements for parameterized queries against a real server', async () => {
    const rows = await sql<{ value: number }[]>`
      SELECT ${41} + ${1} AS value
    `

    expect(rows[0]?.value).toBe(42)

    const secondRows = await sql<{ value: number }[]>`
      SELECT ${10} + ${5} AS value
    `

    expect(secondRows[0]?.value).toBe(15)
  })

  it('commits and rolls back transactions against a real server', async () => {
    await sql.begin(async (tx) => {
      await tx`INSERT INTO ${tx.identifier(INTEGRATION_TABLE)} ${tx({ email: 'commit@test.dev' })}`
    })

    await expect(
      sql.begin(async (tx) => {
        await tx`INSERT INTO ${tx.identifier(INTEGRATION_TABLE)} ${tx({ email: 'rollback@test.dev' })}`
        throw new Error('force rollback')
      })
    ).rejects.toThrow('force rollback')

    const rows = await sql<{ email: string }[]>`
      SELECT email
      FROM ${sql.identifier(INTEGRATION_TABLE)}
      ORDER BY id ASC
    `

    expect(rows.map((row) => row.email)).toEqual(['commit@test.dev'])
  })

  it('surfaces real mysql errors', async () => {
    await expect(
      sql`SELECT * FROM ${sql.identifier(`${INTEGRATION_TABLE}_missing`)}`
    ).rejects.toMatchObject({
      name: 'MySQLError',
      code: 1146,
      sqlState: '42S02'
    })
  })
})

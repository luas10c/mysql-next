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

  it('does not drop small binary rows starting with 00 00 00', async () => {
    await sql`${sql.unsafe('DROP TABLE IF EXISTS cnt')}`
    await sql`CREATE TABLE cnt (user_id INT, likes TINYINT)`
    await sql`INSERT INTO cnt VALUES (10, 5), (0, 0), (11, 7)`
    const rows = await sql<{ user_id: number, likes: number }[]>`
      SELECT user_id, likes FROM cnt WHERE likes >= ${0} ORDER BY user_id
    `
    expect(rows.map((r) => [r.user_id, r.likes])).toEqual([
      [0, 0],
      [10, 5],
      [11, 7]
    ])
    const after = await sql<{ v: number }[]>`SELECT ${1} AS v`
    expect(after[0]?.v).toBe(1)
    await sql`${sql.unsafe('DROP TABLE cnt')}`
  })

  it('returns Buffer for BLOB and binary columns', async () => {
    await sql`${sql.unsafe('DROP TABLE IF EXISTS blobs')}`
    await sql`CREATE TABLE blobs (data BLOB, bin VARBINARY(16))`
    const raw = Buffer.from([0xff, 0x00, 0xfe, 0x80])
    await sql`INSERT INTO blobs VALUES (${raw}, ${raw})`
    const prepared = await sql<{ data: Buffer, bin: Buffer }[]>`
      SELECT data, bin FROM blobs WHERE data = ${raw}
    `
    expect(prepared[0]?.data).toEqual(raw)
    expect(prepared[0]?.bin).toEqual(raw)
    const text = await sql<{ data: Buffer }[]>`SELECT data FROM blobs`
    expect(text[0]?.data).toEqual(raw)
    await sql`${sql.unsafe('DROP TABLE blobs')}`
  })

  it('uses a savepoint for nested transactions so outer rollback still works', async () => {
    await sql`${sql.unsafe('DROP TABLE IF EXISTS txrows')}`
    await sql`CREATE TABLE txrows (v INT)`
    await expect(
      sql.begin(async (tx) => {
        await tx`INSERT INTO txrows VALUES (${1})`
        await tx.begin(async (inner) => {
          await inner`INSERT INTO txrows VALUES (${2})`
        })
        throw new Error('rollback outer')
      })
    ).rejects.toThrow('rollback outer')
    const rows = await sql<{ v: number }[]>`SELECT v FROM txrows`
    expect([...rows]).toEqual([])
    await sql`${sql.unsafe('DROP TABLE txrows')}`
  })

  it('rejects bare arrays as single parameter values', async () => {
    const input = ['a', 'b', 'segredo'] as unknown as string
    expect(
      () => sql`SELECT * FROM txrows WHERE v = ${input}`
    ).toThrow('sql([...])')
  })

  it('returns exact bigint lastInsertId above MAX_SAFE_INTEGER', async () => {
    await sql`${sql.unsafe('DROP TABLE IF EXISTS bigid')}`
    await sql`CREATE TABLE bigid (id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT, v INT)`
    await sql`${sql.unsafe('ALTER TABLE bigid AUTO_INCREMENT = 9007199254740993')}`
    const insert = await sql`INSERT INTO bigid (v) VALUES (${1})` as unknown as { lastInsertId: unknown }
    expect('lastInsertId' in insert).toBe(true)
    expect(insert.lastInsertId).toBe(9007199254740993n)
    await sql`${sql.unsafe('DROP TABLE bigid')}`
  })

  it('handles CALL with a result set and drains multiple results', async () => {
    await sql`${sql.unsafe('DROP PROCEDURE IF EXISTS p_test')}`
    await sql`${sql.unsafe('CREATE PROCEDURE p_test() BEGIN SELECT 42 AS x; END')}`
    const rows = await sql<{ x: number }[]>`CALL p_test()`
    expect(rows[0]?.x).toBe(42)
    const after = await sql<{ v: number }[]>`SELECT ${7} AS v`
    expect(after[0]?.v).toBe(7)
    await sql`${sql.unsafe('DROP PROCEDURE p_test')}`
  })

  it(
    'round-trips values larger than a single 16MB packet',
    async () => {
      await sql`${sql.unsafe('DROP TABLE IF EXISTS bigblob')}`
      await sql`CREATE TABLE bigblob (data LONGBLOB)`
      const big = Buffer.alloc(17 * 1024 * 1024, 0x61)
      await sql`INSERT INTO bigblob VALUES (${big})`
      const rows = await sql<{ len: number }[]>`
        SELECT LENGTH(data) AS len FROM bigblob
      `
      expect(rows[0]?.len).toBe(big.length)
      await sql`${sql.unsafe('DROP TABLE bigblob')}`
    },
    60_000
  )

  it('connects over TLS and rejects untrusted self-signed certificates by default', async () => {
    const tlsSql = mysql(databaseUrl, {
      max: 1,
      ssl: { rejectUnauthorized: false }
    })

    try {
      const rows = await tlsSql<{ Value: string }[]>`
        SHOW STATUS LIKE 'Ssl_cipher'
      `
      expect(rows[0]?.Value).toBeTruthy()
    }
    finally {
      await tlsSql.end()
    }

    const strictTlsSql = mysql(databaseUrl, { max: 1, ssl: true })
    try {
      await expect(strictTlsSql`SELECT 1`).rejects.toThrow()
    }
    finally {
      await strictTlsSql.end().catch(() => undefined)
    }
  })

  it('authenticates with caching_sha2_password over plain TCP on a cold cache', async () => {
    const user = `sha2_${Date.now().toString(36)}`
    const pass = 'ColdCache#2026'
    const adminUrl = new URL(databaseUrl)
    const targetDb = decodeURIComponent(adminUrl.pathname.replace(/^\//, ''))

    await sql`${sql.unsafe(`DROP USER IF EXISTS '${user}'@'%'`)}`
    await sql`${sql.unsafe(`CREATE USER '${user}'@'%' IDENTIFIED WITH caching_sha2_password BY '${pass}'`)}`
    await sql`${sql.unsafe(`GRANT SELECT ON \`${targetDb}\`.* TO '${user}'@'%'`)}`
    await sql`${sql.unsafe('FLUSH PRIVILEGES')}`

    const coldUrl = new URL(databaseUrl)
    coldUrl.username = user
    coldUrl.password = pass

    const coldSql = mysql(coldUrl.toString(), { max: 1, ssl: false })
    try {
      const rows = await coldSql<{ value: number }[]>`SELECT 1 AS value`
      expect(rows[0]?.value).toBe(1)
    }
    finally {
      await coldSql.end().catch(() => undefined)
      await sql`${sql.unsafe(`DROP USER IF EXISTS '${user}'@'%'`)}`
    }
  })
})

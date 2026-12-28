import {
  beforeAll,
  afterAll,
  describe,
  it,
  expect
} from '@jest/globals'

import mysql, { type Sql } from '#/index'

const databaseUrl = process.env.DATABASE_URL as string

describe('mysql regressions (fixes.md)', () => {
  let sql: Sql

  beforeAll(() => {
    sql = mysql(databaseUrl, { max: 2, prepare: true })
  })

  afterAll(async () => {
    await sql.end()
  })

  it('C1: does not drop small binary rows starting with 00 00 00', async () => {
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
    // The connection must stay in sync for the next query.
    const after = await sql<{ v: number }[]>`SELECT ${1} AS v`
    expect(after[0]?.v).toBe(1)
    await sql`${sql.unsafe('DROP TABLE cnt')}`
  })

  it('C5: returns Buffer for BLOB and binary columns', async () => {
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

  it('C6: nested begin uses a savepoint; outer rollback still works', async () => {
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

  it('S1: bare arrays are rejected as single values', async () => {
    const input = ['a', 'b', 'segredo'] as unknown as string
    expect(
      () => sql`SELECT * FROM txrows WHERE v = ${input}`
    ).toThrow('sql([...])')
  })

  it('B10: lastInsertId above MAX_SAFE_INTEGER is exact', async () => {
    await sql`${sql.unsafe('DROP TABLE IF EXISTS bigid')}`
    await sql`CREATE TABLE bigid (id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT, v INT)`
    await sql`${sql.unsafe('ALTER TABLE bigid AUTO_INCREMENT = 9007199254740993')}`
    const insert = await sql`INSERT INTO bigid (v) VALUES (${1})` as unknown as { lastInsertId: unknown }
    expect('lastInsertId' in insert).toBe(true)
    expect(insert.lastInsertId).toBe(
      9007199254740993n
    )
    await sql`${sql.unsafe('DROP TABLE bigid')}`
  })

  it('B13: CALL with a result set works (multiple results drained)', async () => {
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
})

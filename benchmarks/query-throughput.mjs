import { performance } from 'node:perf_hooks'

import mysql from '../dist/index.js'

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  console.error('Set DATABASE_URL to run benchmarks.')
  process.exit(1)
}

const iterations = Number(process.env.BENCH_ITERATIONS ?? 2000)

async function run(label, fn) {
  const start = performance.now()
  await fn()
  const elapsed = performance.now() - start
  const ops = Math.round((iterations / elapsed) * 1000)
  console.log(`${label}: ${elapsed.toFixed(1)} ms (${ops} ops/s)`)
}

const sql = mysql(databaseUrl, { max: 1, prepare: true })

try {
  await sql`SELECT 1`
  await run(`text SELECT 1 x${iterations}`, async () => {
    for (let i = 0; i < iterations; i++) {
      await sql.unsafe('SELECT 1')
    }
  })

  await run(`prepared SELECT ? x${iterations}`, async () => {
    for (let i = 0; i < iterations; i++) {
      await sql`SELECT ${i} AS n`
    }
  })
}
finally {
  await sql.end()
}

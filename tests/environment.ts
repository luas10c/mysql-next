import NodeEnvironment from 'jest-environment-node'
import type {
  JestEnvironmentConfig,
  EnvironmentContext
} from '@jest/environment'
import { config } from 'dotenv'
import { join } from 'node:path'

import { mysql } from '../src/index'

const rootDir = process.cwd()
config({ path: join(rootDir, '.env.local'), quiet: true })

const INTEGRATION_TABLE = 'test'

function getDatabaseUrl(): string | undefined {
  return process.env.DATABASE_URL
}

function getTargetDatabaseName(databaseUrl: string): string {
  const parsed = new URL(databaseUrl)
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''))

  if (!databaseName) {
    throw new Error('DATABASE_URL must include a database name')
  }

  return databaseName
}

function getAdminDatabaseUrl(databaseUrl: string): string {
  const parsed = new URL(databaseUrl)
  parsed.pathname = '/'
  return parsed.toString()
}

export default class JestEnvironment extends NodeEnvironment {
  constructor(config: JestEnvironmentConfig, ctx: EnvironmentContext) {
    super(config, ctx)
  }

  async setup(): Promise<void> {
    await super.setup()

    const databaseUrl = getDatabaseUrl()
    if (!databaseUrl) return

    try {
      const databaseName = getTargetDatabaseName(databaseUrl)
      const adminSql = mysql(getAdminDatabaseUrl(databaseUrl))

      try {
        await adminSql`CREATE DATABASE IF NOT EXISTS ${adminSql.identifier(databaseName)}`
      }
      finally {
        await adminSql.end()
      }

      const sql = mysql(databaseUrl)

      try {
        await sql`${sql.unsafe(`
          CREATE TABLE IF NOT EXISTS ${INTEGRATION_TABLE} (
            id INT PRIMARY KEY AUTO_INCREMENT,
            email VARCHAR(255) NOT NULL
          )
        `)}`
      }
      finally {
        await sql.end()
      }
    }
    catch (err) {
      console.warn('Integration environment setup skipped or failed:', (err as Error).message)
    }
  }

  async teardown(): Promise<void> {
    const databaseUrl = getDatabaseUrl()
    if (databaseUrl) {
      try {
        const databaseName = getTargetDatabaseName(databaseUrl)
        const sql = mysql(databaseUrl)

        try {
          await sql`DROP TABLE IF EXISTS ${sql.identifier(INTEGRATION_TABLE)}`
        }
        finally {
          await sql.end().catch(() => undefined)
        }

        const adminSql = mysql(getAdminDatabaseUrl(databaseUrl))

        try {
          await adminSql`DROP DATABASE IF EXISTS ${adminSql.identifier(databaseName)}`
        }
        finally {
          await adminSql.end().catch(() => undefined)
        }
      }
      catch {
        // ignore teardown errors
      }
    }

    await super.teardown()
  }
}

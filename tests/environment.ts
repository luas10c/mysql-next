import NodeEnvironment from 'jest-environment-node'
import type {
  JestEnvironmentConfig,
  EnvironmentContext
} from '@jest/environment'
import { config } from 'dotenv'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

import { mysql } from '../dist/index.js'

const rootDir = process.cwd()
config({ path: join(rootDir, '.env.local'), quiet: true })

const INTEGRATION_TABLE = 'test'

function getDatabaseUrl(): string | undefined {
  return process.env.DATABASE_URL
}

function createTempDatabaseName(): string {
  return `mysql_next_test_${randomBytes(6).toString('hex')}`
}

function getDatabaseUrlWithName(databaseUrl: string, databaseName: string): string {
  const parsed = new URL(databaseUrl)
  parsed.pathname = databaseName ? `/${encodeURIComponent(databaseName)}` : '/'
  return parsed.toString()
}

function getAdminDatabaseUrl(databaseUrl: string): string {
  return getDatabaseUrlWithName(databaseUrl, '')
}

async function withClient(
  url: string,
  fn: (sql: ReturnType<typeof mysql>) => Promise<void>
): Promise<void> {
  const sql = mysql(url)
  try {
    await fn(sql)
  }
  finally {
    await sql.end().catch(() => undefined)
  }
}

export default class JestEnvironment extends NodeEnvironment {
  private _tempDatabase: string | null = null
  private _adminUrl: string | null = null
  private _originalDatabaseUrl: string | undefined

  constructor(config: JestEnvironmentConfig, ctx: EnvironmentContext) {
    super(config, ctx)
  }

  async setup(): Promise<void> {
    await super.setup()

    const databaseUrl = getDatabaseUrl()
    if (!databaseUrl) return

    let adminUrl: string
    let tempUrl: string
    const tempDatabase = createTempDatabaseName()

    try {
      adminUrl = getAdminDatabaseUrl(databaseUrl)
      tempUrl = getDatabaseUrlWithName(databaseUrl, tempDatabase)
    }
    catch {
      console.warn('Integration environment setup skipped: invalid DATABASE_URL')
      return
    }

    // Never run against (or drop) the database named in DATABASE_URL.
    this._originalDatabaseUrl = databaseUrl
    this._tempDatabase = tempDatabase
    this._adminUrl = adminUrl
    process.env.DATABASE_URL = tempUrl
    this.global.process.env.DATABASE_URL = tempUrl

    try {
      await withClient(adminUrl, async (adminSql) => {
        await adminSql`CREATE DATABASE ${adminSql.identifier(tempDatabase)}`
      })

      await withClient(tempUrl, async (sql) => {
        await sql`${sql.unsafe(`
          CREATE TABLE ${INTEGRATION_TABLE} (
            id INT PRIMARY KEY AUTO_INCREMENT,
            email VARCHAR(255) NOT NULL
          )
        `)}`
      })
    }
    catch (err) {
      console.warn('Integration environment setup skipped or failed:', (err as Error).message)
    }
  }

  async teardown(): Promise<void> {
    if (this._tempDatabase && this._adminUrl) {
      const tempDatabase = this._tempDatabase
      try {
        await withClient(this._adminUrl, async (adminSql) => {
          await adminSql`DROP DATABASE IF EXISTS ${adminSql.identifier(tempDatabase)}`
        })
      }
      catch {
        // ignore teardown errors
      }
    }

    if (this._originalDatabaseUrl !== undefined) {
      process.env.DATABASE_URL = this._originalDatabaseUrl
      this.global.process.env.DATABASE_URL = this._originalDatabaseUrl
    }

    await super.teardown()
  }
}

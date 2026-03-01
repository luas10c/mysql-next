import NodeEnvironment from 'jest-environment-node'
import type {
  JestEnvironmentConfig,
  EnvironmentContext
} from '@jest/environment'
import { config } from 'dotenv'
import { join } from 'node:path'

import { mysql } from '#/index'

config({
  path: join(import.meta.dirname, '..', '.env.local'),
  quiet: true
})

const INTEGRATION_TABLE = 'test'

function requireDatabaseUrl(): string {
  const databaseUrl = process.env.DATABASE_URL

  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required for integration tests')
  }

  return databaseUrl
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

    const databaseUrl = requireDatabaseUrl()
    const databaseName = getTargetDatabaseName(databaseUrl)
    const adminSql = mysql(getAdminDatabaseUrl(databaseUrl))

    try {
      await adminSql`CREATE DATABASE IF NOT EXISTS ${adminSql.identifier(databaseName)}`
    } finally {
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
    } finally {
      await sql.end()
    }
  }

  async teardown(): Promise<void> {
    const databaseUrl = requireDatabaseUrl()
    const databaseName = getTargetDatabaseName(databaseUrl)
    const sql = mysql(databaseUrl)

    try {
      await sql`DROP TABLE IF EXISTS ${sql.identifier(INTEGRATION_TABLE)}`
    } finally {
      await sql.end().catch(() => undefined)
    }

    const adminSql = mysql(getAdminDatabaseUrl(databaseUrl))

    try {
      await adminSql`DROP DATABASE IF EXISTS ${adminSql.identifier(databaseName)}`
    } finally {
      await adminSql.end().catch(() => undefined)
    }

    await super.teardown()
  }
}

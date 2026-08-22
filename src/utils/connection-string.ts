import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls'
import type { ConnectionOptions, PoolOptions } from '../types'

// Numeric params must be valid non-negative integers; anything else is
// rejected (instead of propagating NaN into pool configuration).
function readIntParam(
  params: URLSearchParams,
  name: string
): number | undefined {
  const raw = params.get(name)
  if (raw === null || raw === '') return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) return undefined
  return value
}

export function parseConnectionString(url: string): PoolOptions {
  const parsed = new URL(url)

  if (parsed.protocol !== 'mysql:') {
    throw new Error(
      `Unsupported protocol: ${parsed.protocol} (expected mysql:)`
    )
  }

  const options: PoolOptions = {}

  if (parsed.hostname) options.host = decodeURIComponent(parsed.hostname)
  if (parsed.port) options.port = parseInt(parsed.port, 10)
  if (parsed.username) options.user = decodeURIComponent(parsed.username)
  if (parsed.password) options.password = decodeURIComponent(parsed.password)

  const socketPath = parsed.searchParams.get('socketPath')
  if (socketPath) options.socketPath = decodeURIComponent(socketPath)

  const db = parsed.pathname.replace(/^\//, '')
  if (db) options.database = decodeURIComponent(db)

  const ct = readIntParam(parsed.searchParams, 'connectTimeout')
  if (ct !== undefined) options.connectTimeout = ct

  const max = readIntParam(parsed.searchParams, 'max')
  if (max !== undefined) options.max = max

  const idleTimeout = readIntParam(parsed.searchParams, 'idleTimeout')
  if (idleTimeout !== undefined) options.idleTimeout = idleTimeout

  const acquireTimeout = readIntParam(parsed.searchParams, 'acquireTimeout')
  if (acquireTimeout !== undefined) options.acquireTimeout = acquireTimeout

  const ssl = parsed.searchParams.get('ssl')
  if (ssl === 'true') options.ssl = true
  if (ssl === 'false') options.ssl = false

  const rejectUnauthorized = parsed.searchParams.get('rejectUnauthorized')
  if (rejectUnauthorized === 'false') {
    options.ssl = {
      ...(options.ssl as TlsConnectionOptions | undefined),
      rejectUnauthorized: false
    }
  }

  return options
}

export function resolvePoolOptions(
  optionsOrUrl: PoolOptions | string,
  overrides?: PoolOptions
): PoolOptions {
  if (typeof optionsOrUrl === 'string') {
    return {
      ...parseConnectionString(optionsOrUrl),
      ...overrides
    }
  }

  return {
    ...optionsOrUrl,
    ...overrides
  }
}

export function resolveConnectionOptions(
  optionsOrUrl: ConnectionOptions | string = {},
  overrides?: ConnectionOptions
): ConnectionOptions {
  if (typeof optionsOrUrl === 'string') {
    return {
      ...parseConnectionString(optionsOrUrl),
      ...overrides
    }
  }

  return {
    ...optionsOrUrl,
    ...overrides
  }
}

import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls'
import type { ConnectionOptions, PoolOptions } from '../types'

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

  const ct = parsed.searchParams.get('connectTimeout')
  if (ct) options.connectTimeout = parseInt(ct, 10)

  const max = parsed.searchParams.get('max')
  if (max) options.max = parseInt(max, 10)

  const idleTimeout = parsed.searchParams.get('idleTimeout')
  if (idleTimeout) options.idleTimeout = parseInt(idleTimeout, 10)

  const acquireTimeout = parsed.searchParams.get('acquireTimeout')
  if (acquireTimeout) options.acquireTimeout = parseInt(acquireTimeout, 10)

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

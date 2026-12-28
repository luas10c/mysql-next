import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls'
import type { ConnectionOptions, PoolOptions } from '../types'

const KNOWN_PARAMS = new Set([
  'socketPath',
  'connectTimeout',
  'max',
  'idleTimeout',
  'acquireTimeout',
  'drainTimeout',
  'ssl',
  'ssl-mode',
  'rejectUnauthorized'
])

// Numeric params must be valid non-negative integers; anything else is
// rejected rather than silently dropped or turned into NaN.
function readIntParam(
  params: URLSearchParams,
  name: string
): number | undefined {
  const raw = params.get(name)
  if (raw === null || raw === '') return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid value for connection parameter: ${name}`)
  }
  return value
}

function readBoolParam(
  params: URLSearchParams,
  name: string
): boolean | undefined {
  const raw = params.get(name)
  if (raw === null) return undefined
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`Invalid value for connection parameter: ${name}`)
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  }
  catch {
    throw new Error('Invalid connection string')
  }
}

export function parseConnectionString(url: string): PoolOptions {
  let parsed: URL
  try {
    parsed = new URL(url)
  }
  catch {
    // Never attach the raw URL (it may contain the password) to the error.
    throw new Error('Invalid connection string')
  }

  if (parsed.protocol !== 'mysql:') {
    throw new Error(
      `Unsupported protocol: ${parsed.protocol} (expected mysql:)`
    )
  }

  for (const name of parsed.searchParams.keys()) {
    if (!KNOWN_PARAMS.has(name)) {
      throw new Error(`Unsupported connection parameter: ${name}`)
    }
  }

  const options: PoolOptions = {}

  if (parsed.hostname) {
    // URL keeps IPv6 hosts without brackets, but strip defensively so a
    // bracketed literal can never reach DNS as-is.
    options.host = safeDecode(parsed.hostname).replace(/^\[(.*)\]$/, '$1')
  }
  if (parsed.port) options.port = parseInt(parsed.port, 10)
  if (parsed.username) options.user = safeDecode(parsed.username)
  if (parsed.password) options.password = safeDecode(parsed.password)

  const socketPath = parsed.searchParams.get('socketPath')
  if (socketPath) options.socketPath = safeDecode(socketPath)

  const db = parsed.pathname.replace(/^\//, '')
  if (db) options.database = safeDecode(db)

  const ct = readIntParam(parsed.searchParams, 'connectTimeout')
  if (ct !== undefined) options.connectTimeout = ct

  const max = readIntParam(parsed.searchParams, 'max')
  if (max !== undefined) options.max = max

  const idleTimeout = readIntParam(parsed.searchParams, 'idleTimeout')
  if (idleTimeout !== undefined) options.idleTimeout = idleTimeout

  const acquireTimeout = readIntParam(parsed.searchParams, 'acquireTimeout')
  if (acquireTimeout !== undefined) options.acquireTimeout = acquireTimeout

  const drainTimeout = readIntParam(parsed.searchParams, 'drainTimeout')
  if (drainTimeout !== undefined) options.drainTimeout = drainTimeout

  const ssl = readBoolParam(parsed.searchParams, 'ssl')
  const sslMode = parsed.searchParams.get('ssl-mode')
  const rejectUnauthorized = readBoolParam(
    parsed.searchParams,
    'rejectUnauthorized'
  )

  let sslOption: PoolOptions['ssl']
  if (ssl !== undefined) {
    sslOption = ssl
  }
  else if (sslMode !== null) {
    switch (sslMode.toUpperCase()) {
      case 'DISABLED':
        sslOption = false
        break
      case 'REQUIRED':
        sslOption = true
        break
      case 'VERIFY_CA':
      case 'VERIFY_IDENTITY':
        sslOption = { rejectUnauthorized: true } as TlsConnectionOptions
        break
      default:
        throw new Error('Invalid value for connection parameter: ssl-mode')
    }
  }

  if (rejectUnauthorized !== undefined && sslOption !== false) {
    sslOption = {
      ...(typeof sslOption === 'object' ? sslOption : {}),
      rejectUnauthorized
    } as TlsConnectionOptions
  }

  if (sslOption !== undefined) options.ssl = sslOption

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

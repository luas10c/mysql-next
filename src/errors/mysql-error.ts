export class MySQLError extends Error {
  readonly code: number
  readonly sqlState: string

  constructor(code: number, sqlState: string, message: string) {
    super(`MySQL Error [${code}] (${sqlState}): ${message}`)
    this.name = 'MySQLError'
    this.code = code
    this.sqlState = sqlState
  }
}

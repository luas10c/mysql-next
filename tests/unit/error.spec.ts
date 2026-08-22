import { describe, it, expect } from '@jest/globals'

import { MySQLError } from '#/errors/mysql-error'

describe('MySQLError', () => {
  it('formats mysql errors', () => {
    const error = new MySQLError(1045, '28000', 'Access denied')

    expect(error.name).toBe('MySQLError')
    expect(error.code).toBe(1045)
    expect(error.sqlState).toBe('28000')
    expect(error.message).toBe('MySQL Error [1045] (28000): Access denied')
  })
})

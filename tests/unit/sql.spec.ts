import { describe, it, expect } from '@jest/globals'
import {
  SqlFragment,
  SqlIdentifier,
  buildQuery,
  createSqlHelper
} from '#/template/builder'
import { escapeIdentifier, escapeValue, formatDateTime } from '#/template/format'

function tpl(strings: string[]): TemplateStringsArray {
  return Object.assign([...strings], {
    raw: [...strings]
  }) as TemplateStringsArray
}

describe('sql helpers', () => {
  it('formats dates and rejects invalid dates', () => {
    const date = new Date(2024, 0, 2, 3, 4, 5)
    expect(formatDateTime(date)).toBe('2024-01-02 03:04:05')
    expect(() => formatDateTime(new Date('invalid'))).toThrow(
      'Invalid Date cannot be used in SQL'
    )
  })

  it('builds and validates sql identifiers', () => {
    expect(new SqlIdentifier('db.table').name).toBe('`db`.`table`')
    expect(() => new SqlIdentifier('bad-name')).toThrow('Unsafe SQL identifier')
    expect(() => new SqlIdentifier('users.$bad')).toThrow(
      'Unsafe SQL identifier'
    )
    expect(() => new SqlIdentifier('table.*')).toThrow('Unsafe SQL identifier')
    expect(() => new SqlIdentifier('`users`')).toThrow('Unsafe SQL identifier')
    expect(() => new SqlIdentifier('us`ers')).toThrow('Unsafe SQL identifier')
    expect(escapeIdentifier('users.id')).toBe('`users`.`id`')
  })

  it('escapes primitive values safely', () => {
    expect(escapeValue(null)).toBe('NULL')
    expect(escapeValue(undefined)).toBe('NULL')
    expect(escapeValue(true)).toBe('1')
    expect(escapeValue(false)).toBe('0')
    expect(escapeValue(10)).toBe('10')
    expect(escapeValue(10n)).toBe('10')
    expect(escapeValue(new Date(2024, 0, 2, 3, 4, 5))).toBe(
      '\'2024-01-02 03:04:05\''
    )
    expect(escapeValue(Buffer.from([0xab]))).toBe('X\'ab\'')
    // S7 regression: quotes are doubled, safe under NO_BACKSLASH_ESCAPES.
    expect(escapeValue('a\'b')).toBe('\'a\'\'b\'')
    expect(() => escapeValue(Number.NaN)).toThrow(
      'Non-finite numbers cannot be used in SQL'
    )
  })

  it('builds queries with fragments, identifiers, arrays and values', () => {
    const fragment = new SqlFragment('(?, ?)', [1, 2])
    const identifier = new SqlIdentifier('users.name')

    // S1 regression: a bare array must never expand into IN (...).
    expect(() =>
      buildQuery(
        tpl(['SELECT ', ' FROM users WHERE id = ', ' AND status = ', '']),
        identifier,
        [1, 2] as never,
        'active'
      )).toThrow('sql([...])')

    expect(buildQuery(tpl(['WHERE id = ', '']), fragment)).toEqual({
      text: 'WHERE id IN (?, ?)',
      values: [1, 2]
    })

    expect(() => buildQuery(tpl(['WHERE id = ', '']), [] as never)).toThrow(
      'sql([...])'
    )

    // Explicit sql([]) fragment expands to IN (NULL) for = ...
    expect(
      buildQuery(tpl(['WHERE id = ', '']), new SqlFragment('(NULL)', []))
    ).toEqual({
      text: 'WHERE id IN (NULL)',
      values: []
    })

    // ... and to NOT IN for != / <> (B12 regression).
    expect(buildQuery(tpl(['WHERE id != ', '']), fragment)).toEqual({
      text: 'WHERE id NOT IN (?, ?)',
      values: [1, 2]
    })
    expect(buildQuery(tpl(['WHERE id <> ', '']), fragment)).toEqual({
      text: 'WHERE id NOT IN (?, ?)',
      values: [1, 2]
    })
    expect(() =>
      buildQuery(tpl(['WHERE id >= ', '']), fragment)).toThrow('NOT IN')

    expect(buildQuery(tpl(['SELECT ', '']), { a: 1 } as never)).toEqual({
      text: 'SELECT ?',
      values: ['{"a":1}']
    })
    expect(buildQuery(tpl(['SELECT ', '']), undefined as never)).toEqual({
      text: 'SELECT ?',
      values: [null]
    })
    expect(
      buildQuery(tpl(['SELECT ', '']), Buffer.from('aa') as never)
    ).toEqual({
      text: 'SELECT ?',
      values: [Buffer.from('aa')]
    })
    expect(
      buildQuery(tpl(['SELECT ', '']), new Date(2024, 0, 1) as never)
    ).toEqual({ text: 'SELECT ?', values: [new Date(2024, 0, 1)] })

    expect(buildQuery(tpl(['SELECT ', '']), fragment)).toEqual({
      text: 'SELECT (?, ?)',
      values: [1, 2]
    })
    expect(() => buildQuery(tpl(['WHERE ids ', '']), [1, 2] as never)).toThrow(
      'sql([...])'
    )
  })

  it('creates helper fragments for arrays and objects', () => {
    const sql = createSqlHelper(null)

    expect(sql([1, 2])).toEqual(new SqlFragment('(?, ?)', [1, 2]))
    expect(sql([])).toEqual(new SqlFragment('(NULL)', []))
    expect(sql({ name: 'a' })).toEqual(
      new SqlFragment('(`name`) VALUES (?)', ['a'])
    )
    expect(sql({ name: 'a' }, 'update')).toEqual(
      new SqlFragment('`name` = ?', ['a'])
    )
    expect(() => sql({})).toThrow('Empty object passed to sql()')
    expect(() => sql([[1] as never])).toThrow('sql([...])')
    expect(() => escapeValue(new Date(Number.NaN))).toThrow('Invalid Date')
    expect(escapeValue(new Date(2024, 0, 2, 3, 4, 5, 250))).toBe(
      '\'2024-01-02 03:04:05.250\''
    )
    expect(() => (sql as unknown as (value: number) => unknown)(1)).toThrow(
      'sql() expects an object or array'
    )

    const unsafe = sql.unsafe('NOW()')
    expect(unsafe).toEqual(new SqlFragment('NOW()', []))

    expect(sql.identifier('users.id').name).toBe('`users`.`id`')

    const fragment = sql.fragment(tpl(['SELECT ', '']), 1)
    expect(fragment).toEqual(new SqlFragment('SELECT ?', [1]))
  })
})

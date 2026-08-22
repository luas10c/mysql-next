import { describe, it, expect, jest } from '@jest/globals'
import { PreparedStatementCache } from '#/pool/statement-cache'
import type { PreparedStatementEntry } from '#/pool/statement-cache'

function entry(id: number, sql = `S${id}`): PreparedStatementEntry {
  return {
    id,
    sql,
    params: [],
    columns: [],
    cached: true,
    lastUsedAt: id
  }
}

describe('PreparedStatementCache', () => {
  it('handles default constructor, disabling, deleting, updating existing keys and clearing with onClose callback', () => {
    const defaultCache = new PreparedStatementCache()
    expect(defaultCache.enabled).toBe(true)

    const disabled = new PreparedStatementCache(0)
    expect(disabled.enabled).toBe(false)
    disabled.set('SELECT 1', entry(1))
    expect(disabled.size).toBe(0)
    expect(disabled.get('SELECT 1')).toBeUndefined()

    const onClose = jest.fn()
    const cache = new PreparedStatementCache(2, onClose)
    expect(cache.enabled).toBe(true)

    cache.set('S1', entry(1))
    cache.set('S2', entry(2))
    expect(cache.size).toBe(2)

    const updated = { ...entry(1), lastUsedAt: 99 }
    cache.set('S1', updated)
    expect(cache.size).toBe(2)
    expect(cache.get('S1')?.lastUsedAt).toBe(99)

    expect(cache.delete('S2')).toBe(true)
    expect(cache.size).toBe(1)

    // Eviction test when size >= maxSize
    const evictCache = new PreparedStatementCache(2, onClose)
    evictCache.set('A', entry(10))
    evictCache.set('B', entry(20))
    evictCache.set('C', entry(30)) // Causes eviction of oldest ('A')
    expect(evictCache.size).toBe(2)
    expect(onClose).toHaveBeenCalledWith(10)

    const noCbCache = new PreparedStatementCache(2)
    noCbCache.set('A', entry(1))
    noCbCache.clear()
    expect(noCbCache.size).toBe(0)

    const noCloseEvict = new PreparedStatementCache(1)
    noCloseEvict.set('A', entry(1))
    noCloseEvict.set('B', entry(2))
    expect(noCloseEvict.size).toBe(1)

    cache.clear()
    expect(cache.size).toBe(0)
  })
})

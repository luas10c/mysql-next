import { describe, it, expect, jest } from '@jest/globals'
import { PreparedStatementCache } from '#/pool/statement-cache'

describe('PreparedStatementCache', () => {
  it('handles default constructor, disabling, deleting, updating existing keys and clearing with onClose callback', () => {
    const defaultCache = new PreparedStatementCache()
    expect(defaultCache.enabled).toBe(true)

    const disabled = new PreparedStatementCache(0)
    expect(disabled.enabled).toBe(false)
    disabled.set('SELECT 1', { id: 1 } as any)
    expect(disabled.size).toBe(0)
    expect(disabled.get('SELECT 1')).toBeUndefined()

    const onClose = jest.fn()
    const cache = new PreparedStatementCache(2, onClose)
    expect(cache.enabled).toBe(true)

    const e1 = { id: 1, sql: 'S1' } as any
    const e2 = { id: 2, sql: 'S2' } as any
    const e1Updated = { id: 1, sql: 'S1', updated: true } as any

    cache.set('S1', e1)
    cache.set('S2', e2)
    expect(cache.size).toBe(2)

    cache.set('S1', e1Updated)
    expect(cache.size).toBe(2)
    expect((cache.get('S1') as any).updated).toBe(true)

    expect(cache.delete('S2')).toBe(true)
    expect(cache.size).toBe(1)

    // Eviction test when size >= maxSize
    const evictCache = new PreparedStatementCache(2, onClose)
    evictCache.set('A', { id: 10 } as any)
    evictCache.set('B', { id: 20 } as any)
    evictCache.set('C', { id: 30 } as any) // Causes eviction of oldest ('A')
    expect(evictCache.size).toBe(2)
    expect(onClose).toHaveBeenCalledWith(10)

    const noCbCache = new PreparedStatementCache(2)
    noCbCache.set('A', { id: 1 } as any)
    noCbCache.clear()
    expect(noCbCache.size).toBe(0)

    const noCloseEvict = new PreparedStatementCache(1)
    noCloseEvict.set('A', { id: 1 } as any)
    noCloseEvict.set('B', { id: 2 } as any)
    expect(noCloseEvict.size).toBe(1)

    cache.clear()
    expect(cache.size).toBe(0)
  })
})

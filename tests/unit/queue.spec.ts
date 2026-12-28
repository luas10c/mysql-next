import { describe, it, expect } from '@jest/globals'
import { FastQueue, type QueueNode } from '#/pool/queue'

describe('FastQueue', () => {
  it('supports FIFO operations, node removal and clearing', () => {
    const q = new FastQueue<number>()
    expect(q.length).toBe(0)
    expect(q.shift()).toBeUndefined()

    const n1 = q.push(10)
    const n2 = q.push(20)
    const n3 = q.push(30)
    expect(q.length).toBe(3)
    expect(q.toArray()).toEqual([10, 20, 30])

    expect(q.remove(n2)).toBe(true)
    expect(q.length).toBe(2)
    expect(q.toArray()).toEqual([10, 30])

    expect(q.remove(n1)).toBe(true)
    expect(q.length).toBe(1)
    expect(q.toArray()).toEqual([30])

    expect(q.remove(null)).toBe(false)
    expect(q.remove(n1)).toBe(false)

    expect(q.remove(n3)).toBe(true)
    expect(q.length).toBe(0)

    q.push(100)
    q.push(200)
    expect(q.length).toBe(2)
    q.clear()
    expect(q.length).toBe(0)
    expect(q.shift()).toBeUndefined()
  })

  it('handles detached node removal edge case', () => {
    const q = new FastQueue<number>()
    q.push(1)
    q.push(2)
    const fakeDetachedNode: QueueNode<number> = {
      value: 99,
      next: null,
      prev: null
    }
    expect(q.remove(fakeDetachedNode)).toBe(false)
  })

  it('pops from the tail in LIFO order', () => {
    const q = new FastQueue<string>()
    expect(q.pop()).toBeUndefined()
    q.push('a')
    q.push('b')
    q.push('c')
    expect(q.pop()).toBe('c')
    expect(q.pop()).toBe('b')
    expect(q.length).toBe(1)
    expect(q.pop()).toBe('a')
    expect(q.pop()).toBeUndefined()
    expect(q.length).toBe(0)
  })

  it('shifts elements in sequence until empty', () => {
    const q = new FastQueue<string>()
    expect(q.toArray()).toEqual([])
    q.push('a')
    q.push('b')
    expect(q.shift()).toBe('a')
    expect(q.shift()).toBe('b')
    expect(q.shift()).toBeUndefined()
  })
})

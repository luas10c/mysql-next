import { describe, it, expect } from '@jest/globals'

import { scrambleCachingSha2Password, scrambleNativePassword } from '#/protocol/auth'

describe('auth util', () => {
  it('returns empty buffers for empty passwords', () => {
    expect(scrambleNativePassword('', Buffer.from('scramble'))).toEqual(
      Buffer.alloc(0)
    )
    expect(scrambleCachingSha2Password('', Buffer.from('scramble'))).toEqual(
      Buffer.alloc(0)
    )
  })

  it('scrambles native and caching sha2 passwords deterministically', () => {
    const scramble = Buffer.from('12345678901234567890')

    const native = scrambleNativePassword('secret', scramble)
    const sha2 = scrambleCachingSha2Password('secret', scramble)

    expect(native).toHaveLength(20)
    expect(sha2).toHaveLength(32)
    expect(native.equals(scrambleNativePassword('secret', scramble))).toBe(true)
    expect(sha2.equals(scrambleCachingSha2Password('secret', scramble))).toBe(
      true
    )
  })
})

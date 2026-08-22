import { hash } from 'node:crypto'

function xor(a: Buffer, b: Buffer): Buffer {
  const result = Buffer.allocUnsafe(a.length)
  for (let i = 0; i < a.length; i++) {
    result[i] = a[i] ^ b[i % b.length]
  }
  return result
}

export function scrambleNativePassword(
  password: string,
  scramble: Buffer
): Buffer {
  if (!password) return Buffer.alloc(0)
  const pass = Buffer.from(password, 'utf8')

  const stage1 = hash('sha1', pass, 'buffer')
  const stage2 = hash('sha1', stage1, 'buffer')
  const stage3 = hash('sha1', Buffer.concat([scramble, stage2]), 'buffer')
  return xor(stage1, stage3)
}

export function scrambleCachingSha2Password(
  password: string,
  scramble: Buffer
): Buffer {
  if (!password) return Buffer.alloc(0)
  const pass = Buffer.from(password, 'utf8')

  const p1 = hash('sha256', pass, 'buffer')
  const p2 = hash('sha256', p1, 'buffer')
  const p3 = hash('sha256', Buffer.concat([p2, scramble]), 'buffer')
  return xor(p1, p3)
}

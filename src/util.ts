import { createHash } from 'node:crypto'

function xor(a: Buffer, b: Buffer): Buffer<ArrayBuffer> {
  const result = Buffer.allocUnsafe(a.length)
  for (let i = 0; i < a.length; i++) result[i] = a[i] ^ b[i % b.length]
  return result
}

export function scrambleNativePassword(password: string, scramble: Buffer) {
  if (!password) return Buffer.alloc(0)
  const pass = Buffer.from(password, 'utf8')
  const stage1 = createHash('sha1').update(pass).digest()
  const stage2 = createHash('sha1').update(stage1).digest()
  const stage3 = createHash('sha1').update(scramble).update(stage2).digest()
  return xor(stage1, stage3)
}

export function scrambleCachingSha2Password(
  password: string,
  scramble: Buffer
) {
  if (!password) return Buffer.alloc(0)
  const pass = Buffer.from(password, 'utf8')
  const p1 = createHash('sha256').update(pass).digest()
  const p2 = createHash('sha256').update(p1).digest()
  const p3 = createHash('sha256').update(p2).update(scramble).digest()
  return xor(p1, p3)
}

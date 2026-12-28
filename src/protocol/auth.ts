import { constants as cryptoConstants, hash, publicEncrypt } from 'node:crypto'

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

/** Encrypt a caching_sha2 password for RSA key exchange: XOR the
 * NUL-terminated password with the scramble, then RSA-encrypt it with
 * the server public key (OAEP, as MySQL 8+ expects). */
export function encryptCachingSha2Password(
  password: string,
  scramble: Buffer,
  publicKey: string | Buffer
): Buffer {
  if (!password) return Buffer.from([0])
  const plain = xor(Buffer.from(password + '\0', 'utf8'), scramble)
  return publicEncrypt(
    { key: publicKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING },
    plain
  )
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

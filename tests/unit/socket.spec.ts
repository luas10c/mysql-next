import { describe, it, expect } from '@jest/globals'
import { EventEmitter } from 'node:events'
import type { TLSSocket } from 'node:tls'
import {
  createNetSocket,
  createTlsSocket,
  upgradeSocketToTls,
  type AnySocket
} from '#/connection/socket'

// Minimal duplex-stream surface so node:tls can wrap it in tests.
class FakeSocket extends EventEmitter {
  write = () => true
  end = () => this
  pause = () => this
  resume = () => this
  read = () => null
  destroy = () => this
  cork = () => this
  uncork = () => this
  ref = () => this
  unref = () => this
  address = () => ({ port: 3306 })
}

type TlsFactory = typeof createTlsSocket

interface CapturedFactoryOpts {
  host?: string
  servername?: string
  socket?: unknown
}

function asSocket(fake: FakeSocket): AnySocket {
  return fake as unknown as AnySocket
}

describe('socket helpers', () => {
  it('creates net socket with default fallback host and port', () => {
    const socket = createNetSocket({})
    expect(socket).toBeDefined()
    socket.destroy()
  })

  it('creates socket with socketPath', () => {
    const socket = createNetSocket({ socketPath: '/tmp/mysql.sock' })
    expect(socket).toBeDefined()
    socket.destroy()
  })

  it('handles TLS upgrade success and failure listeners', async () => {
    const fakeBaseSocket = new FakeSocket()
    const fakeTlsSocket = new FakeSocket()

    // Capture factory args in a typed array instead of poking into
    // jest's loosely-typed mock.calls.
    const capturedOpts: CapturedFactoryOpts[] = []
    const tlsFactorySuccess = ((opts: CapturedFactoryOpts) => {
      capturedOpts.push(opts)
      return fakeTlsSocket as unknown as TLSSocket
    }) as unknown as TlsFactory

    const upgradePromise = upgradeSocketToTls(
      asSocket(fakeBaseSocket),
      { host: 'localhost', servername: 'custom.domain' },
      tlsFactorySuccess
    )
    fakeTlsSocket.emit('secureConnect')
    const resolvedSocket = await upgradePromise
    expect(resolvedSocket).toBe(asSocket(fakeTlsSocket))
    // servername override is forwarded to the factory.
    expect(capturedOpts[0]?.servername).toBe('custom.domain')

    // Empty host falls back to the default bind host.
    const fallbackPromise = upgradeSocketToTls(
      asSocket(fakeBaseSocket),
      { host: '', socket: asSocket(fakeBaseSocket) },
      tlsFactorySuccess
    )
    fakeTlsSocket.emit('secureConnect')
    await fallbackPromise
    expect(capturedOpts[1]?.host).toBe('127.0.0.1')
    // S9 regression: IP hosts get no SNI servername.
    expect(capturedOpts[1]?.servername).toBeUndefined()

    const failSocket = new FakeSocket()
    const tlsFactoryFail = (() =>
      failSocket as unknown as TLSSocket) as unknown as TlsFactory

    const failPromise = upgradeSocketToTls(
      asSocket(fakeBaseSocket),
      { host: 'localhost' },
      tlsFactoryFail
    )
    failSocket.emit('error', new Error('TLS error'))
    await expect(failPromise).rejects.toThrow('TLS error')
  })

  it('wraps a socket into a TLSSocket via node:tls', () => {
    const base = new FakeSocket()
    const tlsSocket = createTlsSocket({
      socket: asSocket(base),
      host: 'localhost',
      rejectUnauthorized: false
    })
    expect(tlsSocket).toBeDefined()
    tlsSocket.destroy()
  })
})

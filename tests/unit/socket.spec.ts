import { describe, it, expect, jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import {
  createNetSocket,
  createTlsSocket,
  upgradeSocketToTls
} from '#/connection/socket'

class FakeSocket extends EventEmitter {
  write = jest.fn(() => true)
  destroy = jest.fn()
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
    const fakeBaseSocket = new FakeSocket() as any
    const fakeTlsSocket = new FakeSocket() as any

    const tlsFactorySuccess = jest.fn((opts: any) => fakeTlsSocket)

    const upgradePromise = upgradeSocketToTls(
      fakeBaseSocket,
      { host: 'localhost' },
      tlsFactorySuccess as any
    )
    fakeTlsSocket.emit('secureConnect')
    const resolvedSocket = await upgradePromise
    expect(resolvedSocket).toBe(fakeTlsSocket)

    const upgradePromise2 = upgradeSocketToTls(
      fakeBaseSocket,
      { host: '' } as any,
      tlsFactorySuccess as any
    )
    fakeTlsSocket.emit('secureConnect')
    await upgradePromise2

    const failSocket = new FakeSocket() as any
    const tlsFactoryFail = jest.fn(() => failSocket)

    const failPromise = upgradeSocketToTls(
      fakeBaseSocket,
      { host: 'localhost' },
      tlsFactoryFail as any
    )
    failSocket.emit('error', new Error('TLS error'))
    await expect(failPromise).rejects.toThrow('TLS error')
  })

  it('covers createTlsSocket wrapper export', () => {
    const tlsModule = require('node:tls')
    const spy = jest.spyOn(tlsModule, 'connect').mockReturnValue({} as any)
    const socket = createTlsSocket({ socket: {} as any, host: 'localhost' })
    expect(socket).toBeDefined()
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})

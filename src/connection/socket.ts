import { createConnection, isIP, type Socket } from 'node:net'
import type {
  ConnectionOptions as TlsConnectionOptions,
  TLSSocket
} from 'node:tls'
import * as tls from 'node:tls'

export type AnySocket = Socket | TLSSocket

export interface SocketOptions {
  host?: string
  port?: number
  socketPath?: string
  keepAlive?: number | false
}

export function createNetSocket(options: SocketOptions): AnySocket {
  const socket = options.socketPath
    ? createConnection(options.socketPath)
    : createConnection({
        host: options.host ?? '127.0.0.1',
        port: options.port ?? 3306
      })
  if (options.keepAlive !== false) {
    const delay = typeof options.keepAlive === 'number' ? options.keepAlive : 10_000
    socket.setKeepAlive(true, delay)
  }
  return socket
}

export function createTlsSocket(
  options: TlsConnectionOptions & { socket: AnySocket, host: string }
): TLSSocket {
  // Namespace access (not a destructured binding) keeps this mockable in tests.
  return tls.connect(options)
}

export function upgradeSocketToTls(
  socket: AnySocket,
  options: TlsConnectionOptions & { host: string },
  tlsFactory: typeof createTlsSocket = createTlsSocket
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const host = options.host || '127.0.0.1'

    const tlsSocket = tlsFactory({
      ...options,
      socket,
      host,
      // SNI must be a DNS name; sending an IP triggers DEP0123.
      servername: options.servername ?? (isIP(host) ? undefined : host)
    })

    const handleError = (err: Error) => {
      tlsSocket.removeListener('secureConnect', handleSecureConnect)
      reject(err)
    }

    const handleSecureConnect = () => {
      tlsSocket.removeListener('error', handleError)
      resolve(tlsSocket)
    }

    tlsSocket.once('error', handleError)
    tlsSocket.once('secureConnect', handleSecureConnect)
  })
}

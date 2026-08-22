export interface QueryEvent {
  sql: string
  connectionId?: number
  serverConnectionId?: number
  duration: number
  acquireDuration?: number
  valuesCount: number
  protocol: 'text' | 'prepared'
  rowCount?: number
  error?: Error
  errorCode?: number
  sqlState?: string
}

export interface ConnectionEvents {
  query: (event: QueryEvent) => void
  error: (error: Error) => void
  close: () => void
}

export interface ConnectEvent {
  connectionId: number
}

export interface AcquireEvent {
  connectionId: number
  reused: boolean
  duration: number
}

export interface ReleaseEvent {
  connectionId: number
}

export interface PoolStats {
  total: number
  idle: number
  waiting: number
}

export interface DrainEvent {
  stats: PoolStats
}

export interface PoolEvents {
  connect: (event: ConnectEvent) => void
  acquire: (event: AcquireEvent) => void
  release: (event: ReleaseEvent) => void
  query: (event: QueryEvent) => void
  drain: (event: DrainEvent) => void
  error: (error: Error) => void
}

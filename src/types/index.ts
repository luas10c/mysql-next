export * from './config'
export * from './events'

export interface Packet {
  sequenceId: number
  payload: Buffer
}

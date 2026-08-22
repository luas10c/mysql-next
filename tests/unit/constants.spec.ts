import { describe, it, expect } from '@jest/globals'

import {
  Capabilities,
  Commands,
  FieldFlags,
  ServerStatus,
  Types
} from '#/utils/constants'

describe('constants', () => {
  it('exposes protocol constants', () => {
    expect(Commands.COM_QUIT).toBe(0x01)
    expect(Commands.COM_QUERY).toBe(0x03)
    expect(Commands.COM_PING).toBe(0x0e)
    expect(Commands.COM_RESET_CONNECTION).toBe(0x1f)
    expect(Commands.COM_STMT_PREPARE).toBe(0x16)
    expect(Commands.COM_STMT_EXECUTE).toBe(0x17)
    expect(Commands.COM_STMT_CLOSE).toBe(0x19)

    expect(ServerStatus.SERVER_MORE_RESULTS_EXISTS).toBe(0x0008)
    expect(Capabilities.CLIENT_SSL).toBe(0x00000800)
    expect(Types.NEWDECIMAL).toBe(0xf6)
    expect(FieldFlags.UNSIGNED).toBe(0x0020)
  })
})

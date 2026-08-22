import { readLengthEncodedString } from '../buffer-reader'
import type { ColumnInfo } from '../../types'

export function decodeColumnDefinition(payload: Buffer): ColumnInfo {
  let offset = 0

  const catalog = readLengthEncodedString(payload, offset)
  offset += catalog.bytesRead
  const schema = readLengthEncodedString(payload, offset)
  offset += schema.bytesRead
  const tableAlias = readLengthEncodedString(payload, offset)
  offset += tableAlias.bytesRead
  const table = readLengthEncodedString(payload, offset)
  offset += table.bytesRead
  const nameAlias = readLengthEncodedString(payload, offset)
  offset += nameAlias.bytesRead
  const name = readLengthEncodedString(payload, offset)
  offset += name.bytesRead

  offset += 1
  const charsetNr = payload.readUInt16LE(offset)
  offset += 2
  const columnLength = payload.readUInt32LE(offset)
  offset += 4
  const columnType = payload[offset]
  offset += 1
  const flags = payload.readUInt16LE(offset)
  offset += 2
  const decimals = payload[offset]

  return {
    catalog: catalog.value ?? '',
    schema: schema.value ?? '',
    table: table.value ?? '',
    tableAlias: tableAlias.value ?? '',
    name: name.value ?? '',
    nameAlias: nameAlias.value ?? '',
    charsetNr,
    columnLength,
    columnType,
    flags,
    decimals
  }
}

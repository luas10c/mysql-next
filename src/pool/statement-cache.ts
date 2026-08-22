import type { ColumnInfo } from '../types'

export interface PreparedStatementEntry {
  id: number
  sql: string
  params: ColumnInfo[]
  columns: ColumnInfo[]
  cached: boolean
  lastUsedAt: number
}

export class PreparedStatementCache {
  private map = new Map<string, PreparedStatementEntry>()
  private maxSize: number
  private onClose?: (stmtId: number) => void

  constructor(maxSize = 100, onClose?: (stmtId: number) => void) {
    this.maxSize = Math.max(0, maxSize)
    this.onClose = onClose
  }

  get enabled(): boolean {
    return this.maxSize > 0
  }

  get size(): number {
    return this.map.size
  }

  get(sql: string): PreparedStatementEntry | undefined {
    const entry = this.map.get(sql)
    if (entry) {
      this.map.delete(sql)
      this.map.set(sql, entry)
    }
    return entry
  }

  set(sql: string, entry: PreparedStatementEntry): void {
    if (this.maxSize <= 0) return

    if (this.map.has(sql)) {
      this.map.delete(sql)
    }
    else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value!
      const evicted = this.map.get(oldestKey)
      this.map.delete(oldestKey)
      if (this.onClose) {
        this.onClose(evicted!.id)
      }
    }

    this.map.set(sql, entry)
  }

  delete(sql: string): boolean {
    return this.map.delete(sql)
  }

  clear(): void {
    if (this.onClose) {
      for (const entry of this.map.values()) {
        this.onClose(entry.id)
      }
    }
    this.map.clear()
  }
}

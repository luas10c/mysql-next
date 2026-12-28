export interface QueueNode<T> {
  value: T
  next: QueueNode<T> | null
  prev: QueueNode<T> | null
}

export class FastQueue<T> {
  private head: QueueNode<T> | null = null
  private tail: QueueNode<T> | null = null
  private _size = 0

  get length(): number {
    return this._size
  }

  push(value: T): QueueNode<T> {
    const node: QueueNode<T> = { value, next: null, prev: this.tail }
    if (this.tail) {
      this.tail.next = node
    }
    else {
      this.head = node
    }
    this.tail = node
    this._size++
    return node
  }

  shift(): T | undefined {
    if (!this.head) return undefined
    const node = this.head
    this.head = node.next
    if (this.head) {
      this.head.prev = null
    }
    else {
      this.tail = null
    }
    node.next = null
    this._size--
    return node.value
  }

  pop(): T | undefined {
    if (!this.tail) return undefined
    const node = this.tail
    this.tail = node.prev
    if (this.tail) {
      this.tail.next = null
    }
    else {
      this.head = null
    }
    node.next = null
    node.prev = null
    this._size--
    return node.value
  }

  remove(node: QueueNode<T> | null): boolean {
    if (node === null) return false
    if (node.prev) {
      node.prev.next = node.next
    }
    else if (this.head === node) {
      this.head = node.next
    }
    else {
      return false
    }

    if (node.next) {
      node.next.prev = node.prev
    }
    else {
      this.tail = node.prev
    }

    node.next = null
    node.prev = null
    this._size--
    return true
  }

  clear(): void {
    this.head = null
    this.tail = null
    this._size = 0
  }

  toArray(): T[] {
    const result: T[] = []
    let curr = this.head
    while (curr) {
      result.push(curr.value)
      curr = curr.next
    }
    return result
  }
}

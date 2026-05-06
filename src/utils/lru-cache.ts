// Tiny LRU keyed by string. Backed by Map (insertion-ordered) which makes get-promote-and-set O(1).
// Used hot in the resolver to memoize specifier→absolute-path lookups.

export class LruCache<V> {
  private readonly max: number;
  private readonly map = new Map<string, V>();

  constructor(max = 4096) {
    this.max = max;
  }

  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v === undefined) return undefined;
    // Promote to most-recently-used.
    this.map.delete(key);
    this.map.set(key, v);
    return v;
  }

  set(key: string, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

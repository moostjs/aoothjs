/** Smallest map size an amortized expiry sweep runs at. */
const MIN_SWEEP_SIZE = 1024;

/**
 * A `Map` of rows that carry their own `expiresAt`, for the in-memory stores
 * anyone can make grow: adding a row drops the expired ones each time the map
 * has doubled (amortized), so it stays bounded by the live rows.
 */
export class ExpiringMap<V extends { expiresAt: number }> extends Map<string, V> {
  private sweepAt = MIN_SWEEP_SIZE;

  /** `set` a new row, sweeping expired ones first when the map is due. */
  add(key: string, row: V, now: number): void {
    if (this.size >= this.sweepAt) {
      for (const [k, { expiresAt }] of this) {
        if (expiresAt <= now) this.delete(k);
      }
      this.sweepAt = Math.max(MIN_SWEEP_SIZE, this.size * 2);
    }
    this.set(key, row);
  }
}

/** One write in so many also deletes expired rows, the first of a store object among them. */
const SWEEP_EVERY = 100;
/** At most so many rows per sweep (more than are written between two): no long lock. */
const SWEEP_LIMIT = 500;

interface SweepableTable {
  findMany?(query: {
    filter: Record<string, unknown>;
    controls?: Record<string, unknown>;
  }): Promise<object[]>;
  deleteMany?(filter: Record<string, unknown>): Promise<unknown>;
  getAdapter?(): { isInTransaction?(): boolean };
}

/** Deletes the rows nobody came back for, a few with every {@link SWEEP_EVERY}th write. */
export class ExpiredRowSweeper {
  private writes = 0;

  constructor(
    private readonly table: SweepableTable,
    private readonly pk: string,
    /** How long an expired row stays (ms): a server whose clock is ahead deletes no live one. */
    private readonly keepMs = 0,
  ) {}

  /** Call after a write. Never throws: the write is done. */
  async afterWrite(now: number): Promise<void> {
    if (!this.table.findMany || !this.table.deleteMany) return;
    // Not in a transaction of the app: a delete that fails there fails the sign-in on PostgreSQL,
    // whatever is caught here. The next write outside of one makes up for it.
    if (this.table.getAdapter?.().isInTransaction?.()) return;
    if (this.writes++ % SWEEP_EVERY !== 0) return;
    const end = now - this.keepMs;
    const expired = { expiresAt: { $lte: end } };
    try {
      const rows = await this.table.findMany({
        filter: expired,
        controls: { $select: [this.pk, "expiresAt"], $limit: SWEEP_LIMIT },
      });
      // A table written by hand may not know this filter, and answer with live rows.
      const ids = (rows as Record<string, unknown>[])
        .filter((row) => (row.expiresAt as number) <= end)
        .map((row) => row[this.pk]);
      if (ids.length === 0) return;
      // The end is asked for again: a row can get a later one between the two statements.
      await this.table.deleteMany({ [this.pk]: { $in: ids }, ...expired });
    } catch {
      /* the next sweep tries again */
    }
  }
}

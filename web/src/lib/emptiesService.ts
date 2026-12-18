import type { DatabaseSync } from "node:sqlite";
import type { PortAdapter } from "./ports/adapter";
import type { EmptyAvailability } from "./domain/empties";

/**
 * Keeps the latest reading of empty containers at the terminals (S-068, D-047). One reading
 * serves every company, so the port is asked at most once per interval, by the background
 * refresh (or a page view when there's no recent reading). Old readings are pruned.
 */
export const EMPTIES_MAX_AGE_MS = 30 * 60_000;
const KEEP = 200;
const KIND = "empties";

export interface EmptiesReading {
  current: EmptyAvailability | null;
  /** The reading closest to 24 hours before the current one, for "change since yesterday". */
  dayBefore: EmptyAvailability | null;
  error: string | null;
  checkedAt: string | null;
}

export class EmptiesService {
  private pending: Promise<void> | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly adapter: PortAdapter,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get supported(): boolean {
    return typeof this.adapter.emptyAvailability === "function";
  }

  latest(): EmptiesReading {
    const last = this.db.prepare("SELECT fetched_at, data, error FROM port_readings WHERE kind = ? ORDER BY id DESC LIMIT 1").get(KIND) as
      | { fetched_at: string; data: string | null; error: string | null }
      | undefined;
    const good = this.db.prepare("SELECT fetched_at, data FROM port_readings WHERE kind = ? AND data IS NOT NULL ORDER BY id DESC LIMIT 1").get(KIND) as
      | { fetched_at: string; data: string }
      | undefined;
    const current = good ? (JSON.parse(good.data) as EmptyAvailability) : null;
    let dayBefore: EmptyAvailability | null = null;
    if (good) {
      const target = new Date(Date.parse(good.fetched_at) - 24 * 3_600_000).toISOString();
      const r = this.db
        .prepare("SELECT data FROM port_readings WHERE kind = ? AND data IS NOT NULL AND fetched_at <= ? ORDER BY fetched_at DESC LIMIT 1")
        .get(KIND, target) as { data: string } | undefined;
      dayBefore = r ? (JSON.parse(r.data) as EmptyAvailability) : null;
    }
    return { current, dayBefore, error: last?.error ?? null, checkedAt: last?.fetched_at ?? null };
  }

  /** Asks the port again if the last check is older than maxAgeMs. Concurrent callers share one call. */
  async refreshIfStale(maxAgeMs = EMPTIES_MAX_AGE_MS): Promise<void> {
    if (!this.supported) return;
    const { checkedAt } = this.latest();
    if (checkedAt && this.now().getTime() - Date.parse(checkedAt) < maxAgeMs) return;
    this.pending ??= this.refresh().finally(() => (this.pending = null));
    return this.pending;
  }

  private async refresh(): Promise<void> {
    const fetchedAt = this.now().toISOString();
    try {
      const a = await this.adapter.emptyAvailability!();
      this.db.prepare("INSERT INTO port_readings (kind, source, fetched_at, data) VALUES (?, ?, ?, ?)").run(KIND, a.source, fetchedAt, JSON.stringify({ ...a, fetchedAt }));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.db.prepare("INSERT INTO port_readings (kind, source, fetched_at, error) VALUES (?, ?, ?, ?)").run(KIND, this.adapter.source, fetchedAt, message.slice(0, 300));
    }
    this.db
      .prepare("DELETE FROM port_readings WHERE kind = ? AND id NOT IN (SELECT id FROM port_readings WHERE kind = ? ORDER BY id DESC LIMIT ?)")
      .run(KIND, KIND, KEEP);
  }
}

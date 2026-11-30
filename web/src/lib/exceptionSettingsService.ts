import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_EXCEPTION_SETTINGS, EXCEPTION_KINDS, type ExceptionKind, type ExceptionSettings } from "./domain/exceptions";
import { RatesService } from "./ratesService";

/** Number settings a company can change (everything except on/off and detention free days, which is a rate). */
export const EXCEPTION_NUMBER_KEYS = ["pickupHours", "deliverHours", "vgmHours", "holdCriticalHours", "storageHours", "scheduleChangeHours", "cutoffEarlierHours"] as const;
export type ExceptionNumberKey = (typeof EXCEPTION_NUMBER_KEYS)[number];
export const MAX_HOURS = 24 * 14;

/**
 * Each company's exception preferences (S-063, D-042), stored as overrides of the defaults:
 * a number per setting, and "off:<KIND>" for exceptions turned off.
 */
export class ExceptionSettingsService {
  constructor(private readonly db: DatabaseSync) {}

  private rows(orgId: number): Map<string, number> {
    const rows = this.db.prepare("SELECT key, value FROM org_settings WHERE org_id = ? AND key LIKE 'exc.%'").all(orgId) as { key: string; value: number }[];
    return new Map(rows.map((r) => [r.key.slice(4), r.value]));
  }

  /** The company's own values (only what differs from the defaults). */
  overrides(orgId: number): { numbers: Partial<Record<ExceptionNumberKey, number>>; off: ExceptionKind[] } {
    const m = this.rows(orgId);
    const numbers: Partial<Record<ExceptionNumberKey, number>> = {};
    for (const k of EXCEPTION_NUMBER_KEYS) if (m.has(k)) numbers[k] = m.get(k)!;
    const off = EXCEPTION_KINDS.filter((k) => m.get(`off:${k}`) === 1);
    return { numbers, off };
  }

  /** Everything bookingExceptions needs for this company, including detention free days from its rates. */
  forOrg(orgId: number): ExceptionSettings {
    const { numbers, off } = this.overrides(orgId);
    return { ...DEFAULT_EXCEPTION_SETTINGS, ...numbers, off, detentionFreeDays: new RatesService(this.db).forOrg(orgId).detentionFreeDays };
  }

  /** Saves all settings at once. A value equal to the default is stored as "use the default". */
  save(orgId: number, numbers: Partial<Record<ExceptionNumberKey, number | null>>, off: ExceptionKind[], userId: number | null): void {
    const now = new Date().toISOString();
    const put = this.db.prepare(
      `INSERT INTO org_settings (org_id, key, value, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(org_id, key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    );
    const del = this.db.prepare("DELETE FROM org_settings WHERE org_id = ? AND key = ?");
    this.db.exec("BEGIN");
    try {
      for (const k of EXCEPTION_NUMBER_KEYS) {
        if (!(k in numbers)) continue;
        const v = numbers[k];
        if (v === null || v === undefined || v === DEFAULT_EXCEPTION_SETTINGS[k]) del.run(orgId, `exc.${k}`);
        else {
          if (!Number.isFinite(v) || v < 0 || v > MAX_HOURS) throw new Error(`Hours must be between 0 and ${MAX_HOURS}.`);
          put.run(orgId, `exc.${k}`, v, userId, now);
        }
      }
      for (const kind of EXCEPTION_KINDS) {
        if (off.includes(kind)) put.run(orgId, `exc.off:${kind}`, 1, userId, now);
        else del.run(orgId, `exc.off:${kind}`);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}

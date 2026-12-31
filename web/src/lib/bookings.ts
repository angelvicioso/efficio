import type { DatabaseSync } from "node:sqlite";
import type { Organization, OrgType } from "./auth/accounts";
import { carrierName } from "./domain/carriers";
import type { PortAdapter } from "./ports/adapter";
import type { PortBookingSnapshot } from "./domain/types";

/**
 * Shared bookings (P-001, D-015).
 *
 * A booking is one record per carrier + booking number. An organization can see it when:
 *  - it is a party to the booking (it added it, or was added), or
 *  - it is the carrier organization for the booking's carrier code (implicitly verified).
 *
 * "Claimed" parties added the booking themselves and see port data only.
 * "Verified" parties were confirmed by the carrier and will see shared data as it's added.
 */

export type PartyRole = "exporter" | "carrier" | "trucker" | "terminal" | "warehouse" | "forwarder";
export type PartyStatus = "claimed" | "verified";

export const PARTY_ROLE_LABELS: Record<PartyRole, string> = {
  exporter: "Exporter",
  carrier: "Carrier",
  trucker: "Trucker",
  terminal: "Terminal",
  warehouse: "Warehouse",
  forwarder: "Forwarder",
};

const ROLE_FOR_ORG_TYPE: Record<OrgType, PartyRole> = {
  exporter: "exporter",
  ocean_carrier: "carrier",
  trucking: "trucker",
  port: "terminal",
  warehouse: "warehouse",
  forwarder: "forwarder",
};

/** The organization looking at bookings. */
export type Viewer = Pick<Organization, "id" | "type" | "carrierCode">;

export interface BookingAccess {
  role: PartyRole;
  status: PartyStatus;
  /** "carrier": the viewer is the booking's carrier. "party": the viewer is attached to the booking. */
  via: "carrier" | "party";
  /**
   * Parties only see readings taken after they joined, so a company can't tell that someone
   * else was tracking the same booking before it. It's the last reading's id at join time
   * (ids always increase, so there are no ties, unlike timestamps). 0 for the carrier.
   */
  since: number;
}

export interface StoredSnapshot {
  id: number;
  fetchedAt: string;
  source: string;
  data: PortBookingSnapshot | null;
  error: string | null;
}

export interface TrackedBooking {
  id: number;
  carrierCode: string;
  bookingNumber: string;
  createdAt: string;
  access: BookingAccess;
  latest: StoredSnapshot | null;
  /** Latest earlier snapshot that has data, used for "what changed". */
  previous: StoredSnapshot | null;
}

export interface Party {
  orgId: number;
  orgName: string;
  role: PartyRole;
  status: PartyStatus;
  addedAt: string;
}

/** Why adding a booking failed, so a batch can group the results (S-046). */
export type BookingErrorCode =
  | "rate_limited"
  | "invalid_number"
  | "invalid_carrier"
  | "needs_carrier"
  | "port_unreachable"
  | "not_allowed"
  | "not_found";

export class BookingError extends Error {
  constructor(
    message: string,
    readonly code: BookingErrorCode = "not_allowed",
  ) {
    super(message);
    this.name = "BookingError";
  }
}

/** Most booking numbers one batch may add (each costs a few port lookups; R-018). */
export const MAX_BATCH = 50;
/** One-off look-ups per user per hour (S-070, D-049): keeps guessing other companies' numbers slow, and the port API calm. */
export const LOOKUP_LIMIT_PER_HOUR = 20;
/** Asking again about the same booking within this window reuses the answer (not counted). */
export const LOOKUP_REUSE_MS = 10 * 60_000;

export interface LookupResult {
  carrierCode: string;
  bookingNumber: string;
  snapshot: StoredSnapshot;
  /** True when this is a recent answer reused, not a new port call. */
  reused?: boolean;
}

/**
 * Splits pasted text into booking numbers: commas, semicolons, spaces, tabs or new lines all work
 * (an Excel column, an email list, or one number). Normalized and de-duplicated, in order.
 */
export function parseBookingNumbers(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\s,;]+/)) {
    const n = normalizeBookingNumber(part);
    if (n) seen.add(n);
  }
  return [...seen];
}

export type BatchOutcome = "added" | "already" | "needs_carrier" | "invalid" | "error";

export interface BatchResult {
  bookingNumber: string;
  outcome: BatchOutcome;
  id?: number;
  carrierCode?: string;
  note?: string;
}

/** Bookings stop auto-refreshing this long after their vessel's departure. */
const FINISHED_AFTER_MS = 24 * 60 * 60 * 1000;

/** A carrier code in SCAC form: four letters (e.g. MAEU). Any SCAC the port reports is accepted. */
const SCAC = /^[A-Z]{4}$/;

/** Booking numbers: letters, digits and dashes, 4–30 characters (Q-023). */
const BOOKING_NUMBER = /^[A-Z0-9-]{4,30}$/;

export function normalizeBookingNumber(input: string): string {
  return input.trim().toUpperCase().replace(/\s+/g, "");
}

/** SQL condition: booking `b` is visible to the viewer (params :org, :carrier). */
const VISIBLE = `(b.carrier_code = :carrier
  OR EXISTS (SELECT 1 FROM booking_parties vp WHERE vp.booking_id = b.id AND vp.org_id = :org))`;

function viewerParams(v: Viewer) {
  // A null carrier never equals anything in SQL, so non-carriers only match through parties.
  return { org: v.id, carrier: v.type === "ocean_carrier" ? v.carrierCode : null };
}

interface BookingRow {
  id: number;
  carrier_code: string;
  booking_number: string;
  created_at: string;
}

interface SnapshotRow {
  id: number;
  fetched_at: string;
  source: string;
  data: string | null;
  error: string | null;
}

export class BookingService {
  /** Called after each new port reading is stored, e.g. to send emails (D-037). */
  onSnapshot: ((bookingId: number) => Promise<void>) | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly adapter: PortAdapter,
  ) {}

  /**
   * S-001: the viewer starts tracking carrier + booking number. Finds or creates the shared
   * booking, attaches the viewer as a claimed party, and fetches port data if it's new.
   */
  async add(
    viewer: Viewer,
    input: { carrierCode: string; bookingNumber: string },
    addedBy: number | null = null,
  ): Promise<{ id: number; created: boolean }> {
    const bookingNumber = normalizeBookingNumber(input.bookingNumber);
    if (!BOOKING_NUMBER.test(bookingNumber)) {
      throw new BookingError("Booking numbers should be 4 to 30 letters, digits or dashes.", "invalid_number");
    }
    // No carrier chosen: find it at the port (D-033).
    const carrierCode = input.carrierCode.trim() ? input.carrierCode.trim().toUpperCase() : await this.detectCarrier(bookingNumber);
    if (!SCAC.test(carrierCode)) throw new BookingError("Choose the carrier that issued this booking.", "invalid_carrier");
    if (viewer.type === "ocean_carrier" && viewer.carrierCode !== carrierCode) {
      throw new BookingError("Carriers can only add their own bookings.");
    }

    let booking = this.db
      .prepare("SELECT id FROM bookings WHERE carrier_code = ? AND booking_number = ?")
      .get(carrierCode, bookingNumber) as { id: number } | undefined;
    const isNewBooking = !booking;
    if (!booking) {
      const r = this.db
        .prepare("INSERT INTO bookings (carrier_code, booking_number, created_at) VALUES (?, ?, ?)")
        .run(carrierCode, bookingNumber, new Date().toISOString());
      booking = { id: Number(r.lastInsertRowid) };
    }

    // Carriers see their bookings implicitly; everyone else needs a party link.
    let created = isNewBooking;
    if (viewer.type !== "ocean_carrier") {
      const existing = this.db
        .prepare("SELECT 1 FROM booking_parties WHERE booking_id = ? AND org_id = ?")
        .get(booking.id, viewer.id);
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO booking_parties (booking_id, org_id, role, status, added_by, created_at, since_snapshot)
             VALUES (?, ?, ?, 'claimed', ?, ?, (SELECT COALESCE(MAX(id), 0) FROM snapshots WHERE booking_id = ?))`,
          )
          .run(booking.id, viewer.id, ROLE_FOR_ORG_TYPE[viewer.type], addedBy, new Date().toISOString(), booking.id);
        created = true;
      } else {
        created = false;
      }
    }
    // Port data is shared, but a newly attached party gets a fresh reading so its history starts now.
    if (created) await this.fetch(booking.id);
    return { id: booking.id, created };
  }

  /**
   * Asks the port about a booking once, without tracking it (S-070, D-049): nothing about the
   * booking is stored, only a log line of who looked up what (also the rate limit). Never reads
   * other companies' tracking, so it can't reveal who else follows a booking.
   */
  /**
   * Recent look-ups per user, so asking about the same booking again within a few minutes (an AI
   * re-checking, a follow-up question) neither calls the port nor counts against the hourly limit.
   */
  private readonly lookupCache = new Map<string, { at: number; result: LookupResult }>();

  async lookupOnce(
    viewer: Viewer,
    input: { carrierCode?: string; bookingNumber: string },
    who: { userId: number; orgId: number | null },
    now: Date = new Date(),
  ): Promise<LookupResult> {
    const bookingNumber = normalizeBookingNumber(input.bookingNumber);
    if (!BOOKING_NUMBER.test(bookingNumber)) {
      throw new BookingError("Booking numbers should be 4 to 30 letters, digits or dashes.", "invalid_number");
    }
    const cache = this.lookupCache;
    const key = `${who.userId}|${viewer.id}|${input.carrierCode?.trim().toUpperCase() ?? ""}|${bookingNumber}`;
    for (const [k, v] of cache) if (now.getTime() - v.at > LOOKUP_REUSE_MS) cache.delete(k);
    const hit = cache.get(key);
    if (hit) return { ...hit.result, reused: true };
    // The limit is on different bookings: re-checking one already looked up this hour is free.
    const since = new Date(now.getTime() - 60 * 60_000).toISOString();
    const seen = this.db
      .prepare("SELECT 1 FROM booking_lookups WHERE user_id = ? AND booking_number = ? AND at > ? LIMIT 1")
      .get(who.userId, bookingNumber, since);
    const { n } = this.db.prepare("SELECT COUNT(DISTINCT booking_number) AS n FROM booking_lookups WHERE user_id = ? AND at > ?").get(who.userId, since) as { n: number };
    if (!seen && n >= LOOKUP_LIMIT_PER_HOUR) {
      const { first } = this.db
        .prepare("SELECT MIN(f) AS first FROM (SELECT MIN(at) AS f FROM booking_lookups WHERE user_id = ? AND at > ? GROUP BY booking_number)")
        .get(who.userId, since) as { first: string };
      const mins = Math.max(1, Math.ceil((Date.parse(first) + 60 * 60_000 - now.getTime()) / 60_000));
      throw new BookingError(
        `That's ${LOOKUP_LIMIT_PER_HOUR} different bookings looked up in the last hour, the limit. Bookings already looked up this hour can still be checked again. Try a new one in ${mins} minute${mins === 1 ? "" : "s"}, or track the booking in Efficio.`,
        "rate_limited",
      );
    }
    const log = (carrierCode: string | null, found: boolean) =>
      this.db
        .prepare("INSERT INTO booking_lookups (user_id, org_id, carrier_code, booking_number, found, at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(who.userId, who.orgId, carrierCode, bookingNumber, found ? 1 : 0, now.toISOString());
    let carrierCode = input.carrierCode?.trim().toUpperCase() ?? "";
    if (viewer.type === "ocean_carrier") {
      if (carrierCode && carrierCode !== viewer.carrierCode) {
        log(carrierCode, false);
        throw new BookingError("Carriers can only look up their own bookings.");
      }
      carrierCode = viewer.carrierCode ?? "";
    }
    if (!carrierCode) {
      try {
        carrierCode = await this.detectCarrier(bookingNumber);
      } catch (e) {
        log(null, false);
        throw e;
      }
    }
    if (!SCAC.test(carrierCode)) {
      log(null, false);
      throw new BookingError("Choose the carrier that issued this booking.", "invalid_carrier");
    }
    let data: PortBookingSnapshot | null = null;
    let error: string | null = null;
    try {
      data = await this.adapter.lookupBooking({ carrierCode, bookingNumber });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    log(carrierCode, !!data?.onFile);
    const result: LookupResult = {
      carrierCode,
      bookingNumber,
      snapshot: { id: 0, fetchedAt: data?.fetchedAt ?? now.toISOString(), source: this.adapter.source, data, error },
    };
    if (!error) cache.set(key, { at: now.getTime(), result });
    return result;
  }

  /** Who looked up what (newest first), for the super admin page. */
  recentLookups(limit = 100): { userId: number; orgId: number | null; carrierCode: string | null; bookingNumber: string; found: boolean; at: string }[] {
    return (
      this.db.prepare("SELECT user_id, org_id, carrier_code, booking_number, found, at FROM booking_lookups ORDER BY id DESC LIMIT ?").all(limit) as {
        user_id: number; org_id: number | null; carrier_code: string | null; booking_number: string; found: number; at: string;
      }[]
    ).map((r) => ({ userId: r.user_id, orgId: r.org_id, carrierCode: r.carrier_code, bookingNumber: r.booking_number, found: !!r.found, at: r.at }));
  }

  /**
   * Adds many bookings at once (S-046), one after another so the port isn't flooded.
   * Never throws for a single number: each gets an outcome for the summary.
   */
  async addMany(viewer: Viewer, input: { carrierCode: string; text: string }, addedBy: number | null = null): Promise<BatchResult[]> {
    const numbers = parseBookingNumbers(input.text);
    if (numbers.length === 0) throw new BookingError("Enter at least one booking number.", "invalid_number");
    if (numbers.length > MAX_BATCH) {
      throw new BookingError(`That's ${numbers.length} booking numbers. Please add up to ${MAX_BATCH} at a time.`, "invalid_number");
    }
    const results: BatchResult[] = [];
    for (const bookingNumber of numbers) {
      try {
        const { id, created } = await this.add(viewer, { carrierCode: input.carrierCode, bookingNumber }, addedBy);
        const carrierCode = (this.db.prepare("SELECT carrier_code FROM bookings WHERE id = ?").get(id) as { carrier_code: string }).carrier_code;
        results.push({ bookingNumber, outcome: created ? "added" : "already", id, carrierCode });
      } catch (e) {
        if (!(e instanceof BookingError)) {
          results.push({ bookingNumber, outcome: "error", note: "Something went wrong." });
          continue;
        }
        const outcome: BatchOutcome =
          e.code === "needs_carrier" ? "needs_carrier" : e.code === "invalid_number" ? "invalid" : "error";
        results.push({ bookingNumber, outcome, note: e.message });
      }
    }
    return results;
  }

  /** The one carrier the port has this booking number under, or a clear reason to ask the user. */
  private async detectCarrier(bookingNumber: string): Promise<string> {
    let found: string[];
    try {
      found = await this.adapter.findCarriers(bookingNumber);
    } catch {
      throw new BookingError("Couldn't reach the port to find the carrier. Choose the carrier and try again.", "port_unreachable");
    }
    if (found.length === 1) return found[0];
    if (found.length === 0) {
      throw new BookingError(
        "The terminal doesn't have this booking yet, so Efficio can't tell its carrier. Choose the carrier to start tracking it anyway.",
        "needs_carrier",
      );
    }
    throw new BookingError(
      `This booking number exists under more than one carrier (${found.map(carrierName).join(", ")}). Choose the carrier.`,
      "needs_carrier",
    );
  }

  /** How the viewer can see this booking, or null if it can't. */
  access(viewer: Viewer, bookingId: number): BookingAccess | null {
    const b = this.db.prepare("SELECT carrier_code FROM bookings WHERE id = ?").get(bookingId) as
      | { carrier_code: string }
      | undefined;
    if (!b) return null;
    if (viewer.type === "ocean_carrier" && viewer.carrierCode === b.carrier_code) {
      return { role: "carrier", status: "verified", via: "carrier", since: 0 };
    }
    const p = this.db
      .prepare("SELECT role, status, since_snapshot FROM booking_parties WHERE booking_id = ? AND org_id = ?")
      .get(bookingId, viewer.id) as { role: PartyRole; status: PartyStatus; since_snapshot: number } | undefined;
    return p ? { role: p.role, status: p.status, via: "party", since: p.since_snapshot } : null;
  }

  list(viewer: Viewer): TrackedBooking[] {
    const rows = this.db
      .prepare(`SELECT b.* FROM bookings b WHERE ${VISIBLE} ORDER BY b.created_at DESC, b.id DESC`)
      .all(viewerParams(viewer)) as unknown as BookingRow[];
    return rows.map((r) => this.toTracked(r, this.access(viewer, r.id)!));
  }

  get(viewer: Viewer, id: number): TrackedBooking | null {
    const access = this.access(viewer, id);
    if (!access) return null;
    const r = this.db.prepare("SELECT * FROM bookings WHERE id = ?").get(id) as unknown as BookingRow;
    return this.toTracked(r, access);
  }

  /** S-012: refresh port data for a booking the viewer can see. */
  async refresh(viewer: Viewer, id: number): Promise<StoredSnapshot> {
    if (!this.access(viewer, id)) throw new BookingError("Booking not found.", "not_found");
    return this.fetch(id);
  }

  /** Refresh every booking the viewer can see, or (no viewer) every booking anyone is following. */
  async refreshAll(viewer?: Viewer): Promise<number> {
    const rows = (
      viewer
        ? this.db.prepare(`SELECT b.id FROM bookings b WHERE ${VISIBLE}`).all(viewerParams(viewer))
        : this.db
            .prepare(
              `SELECT b.id FROM bookings b
               WHERE EXISTS (SELECT 1 FROM booking_parties p WHERE p.booking_id = b.id)
                  OR EXISTS (SELECT 1 FROM organizations o WHERE o.carrier_code = b.carrier_code)`,
            )
            .all()
    ) as { id: number }[];
    for (const r of rows) await this.fetch(r.id);
    return rows.length;
  }

  /**
   * Scheduled refresh (D-017): every followed booking, except ones whose vessel sailed more
   * than a day ago. Those won't change in ways exporters act on, so we stop spending API calls.
   */
  async refreshDue(now: Date = new Date()): Promise<{ refreshed: number; skipped: number }> {
    const rows = this.db
      .prepare(
        `SELECT b.id,
           (SELECT s.data FROM snapshots s WHERE s.booking_id = b.id AND s.data IS NOT NULL ORDER BY s.id DESC LIMIT 1) AS data
         FROM bookings b
         WHERE EXISTS (SELECT 1 FROM booking_parties p JOIN organizations po ON po.id = p.org_id
                       WHERE p.booking_id = b.id AND po.deactivated_at IS NULL)
            OR EXISTS (SELECT 1 FROM organizations o WHERE o.carrier_code = b.carrier_code AND o.deactivated_at IS NULL)`,
      )
      .all() as { id: number; data: string | null }[];
    let refreshed = 0;
    let skipped = 0;
    for (const r of rows) {
      const etd = r.data ? (JSON.parse(r.data) as PortBookingSnapshot).vesselVisit?.etd : null;
      if (etd && Date.parse(etd) < now.getTime() - FINISHED_AFTER_MS) {
        skipped++;
        continue;
      }
      await this.fetch(r.id);
      refreshed++;
    }
    return { refreshed, skipped };
  }

  /**
   * The viewer stops following all its bookings (S-050). Other companies keep theirs; shared
   * records nobody follows any more are deleted. Carrier organizations can't: they see their
   * bookings implicitly. Returns how many were removed.
   */
  removeAll(viewer: Viewer): number {
    if (viewer.type === "ocean_carrier") throw new BookingError("Carriers see their bookings automatically and can't remove them.", "not_allowed");
    const n = this.db.prepare("DELETE FROM booking_parties WHERE org_id = ?").run(viewer.id).changes;
    this.deleteAllUnfollowed();
    return Number(n);
  }

  /** The viewer stops following a booking. The shared record goes once nobody follows it. */
  remove(viewer: Viewer, id: number): void {
    this.db.prepare("DELETE FROM booking_parties WHERE booking_id = ? AND org_id = ?").run(id, viewer.id);
    this.deleteIfUnfollowed(id);
  }

  /**
   * Who is on a booking. The carrier sees every party (to verify them).
   * Everyone else sees only their own link: one exporter must never learn that
   * another company claimed the same booking.
   */
  parties(viewer: Viewer, id: number): Party[] {
    const access = this.access(viewer, id);
    if (!access) return [];
    const all = this.db
      .prepare(
        `SELECT p.org_id, o.name, p.role, p.status, p.created_at FROM booking_parties p
         JOIN organizations o ON o.id = p.org_id WHERE p.booking_id = ? ORDER BY p.created_at`,
      )
      .all(id) as { org_id: number; name: string; role: PartyRole; status: PartyStatus; created_at: string }[];
    return all
      .filter((p) => access.via === "carrier" || p.org_id === viewer.id)
      .map((p) => ({ orgId: p.org_id, orgName: p.name, role: p.role, status: p.status, addedAt: p.created_at }));
  }

  /** The carrier confirms a party really is on its booking. */
  verifyParty(viewer: Viewer, bookingId: number, orgId: number): void {
    this.requireCarrier(viewer, bookingId);
    this.db.prepare("UPDATE booking_parties SET status = 'verified' WHERE booking_id = ? AND org_id = ?").run(bookingId, orgId);
  }

  /** The carrier removes a party that shouldn't be on its booking. */
  removeParty(viewer: Viewer, bookingId: number, orgId: number): void {
    this.requireCarrier(viewer, bookingId);
    this.db.prepare("DELETE FROM booking_parties WHERE booking_id = ? AND org_id = ?").run(bookingId, orgId);
    this.deleteIfUnfollowed(bookingId);
  }

  /** Snapshot history the viewer may see (from when it joined, for parties). */
  history(viewer: Viewer, id: number, limit = 20): StoredSnapshot[] {
    const access = this.access(viewer, id);
    if (!access) return [];
    return this.snapshots(id, access.since, limit);
  }

  private snapshots(id: number, since: number, limit: number): StoredSnapshot[] {
    const rows = this.db
      .prepare("SELECT id, fetched_at, source, data, error FROM snapshots WHERE booking_id = ? AND id > ? ORDER BY id DESC LIMIT ?")
      .all(id, since, limit) as unknown as SnapshotRow[];
    return rows.map(toStored);
  }

  private requireCarrier(viewer: Viewer, bookingId: number): void {
    if (this.access(viewer, bookingId)?.via !== "carrier") throw new BookingError("Only the booking's carrier can do this.");
  }

  /** Removes every booking nobody follows any more (e.g. after removing sample data). */
  deleteAllUnfollowed(): number {
    return Number(this.db
      .prepare(
        `DELETE FROM bookings
         WHERE NOT EXISTS (SELECT 1 FROM booking_parties p WHERE p.booking_id = bookings.id)
           AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.carrier_code = bookings.carrier_code)`,
      )
      .run().changes);
  }

  private deleteIfUnfollowed(id: number): void {
    this.db
      .prepare(
        `DELETE FROM bookings WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM booking_parties p WHERE p.booking_id = bookings.id)
         AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.carrier_code = bookings.carrier_code)`,
      )
      .run(id);
  }

  /** Fetch port data and store it as a new snapshot (errors are stored too). */
  private async fetch(id: number): Promise<StoredSnapshot> {
    const row = this.db.prepare("SELECT * FROM bookings WHERE id = ?").get(id) as BookingRow | undefined;
    if (!row) throw new BookingError("Booking not found.", "not_found");
    let data: PortBookingSnapshot | null = null;
    let error: string | null = null;
    try {
      data = await this.adapter.lookupBooking({ carrierCode: row.carrier_code, bookingNumber: row.booking_number });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const fetchedAt = data?.fetchedAt ?? new Date().toISOString();
    const json = data ? JSON.stringify(data) : null;
    // Unchanged readings (D-051): when this reading and the last two are the same, the last one is
    // updated in place instead of adding a row. Runs keep their first and last rows, so "what
    // changed", alerts and history read exactly as before, without a full copy every 5 minutes.
    const last2 = this.db.prepare("SELECT id, source, data, error FROM snapshots WHERE booking_id = ? ORDER BY id DESC LIMIT 2").all(id) as {
      id: number; source: string; data: string | null; error: string | null;
    }[];
    const key = snapshotKey(this.adapter.source, json, error);
    const repeat =
      last2.length === 2 &&
      snapshotKey(last2[0].source, last2[0].data, last2[0].error) === key &&
      snapshotKey(last2[1].source, last2[1].data, last2[1].error) === key &&
      // A company that joined after that row can't see it, so it needs a new one.
      !this.db.prepare("SELECT 1 FROM booking_parties WHERE booking_id = ? AND since_snapshot >= ?").get(id, last2[0].id);
    let snapId: number;
    if (repeat) {
      this.db.prepare("UPDATE snapshots SET fetched_at = ?, data = ? WHERE id = ?").run(fetchedAt, json, last2[0].id);
      snapId = last2[0].id;
    } else {
      const result = this.db
        .prepare("INSERT INTO snapshots (booking_id, fetched_at, source, data, error) VALUES (?, ?, ?, ?, ?)")
        .run(id, fetchedAt, this.adapter.source, json, error);
      snapId = Number(result.lastInsertRowid);
    }
    if (this.onSnapshot) await this.onSnapshot(id);
    return { id: snapId, fetchedAt, source: this.adapter.source, data, error };
  }

  /**
   * One-time cleanup of readings stored before D-051: in each run of identical readings, keeps the
   * first and the last and deletes the ones between (nobody can see a difference). Returns how
   * many were deleted. Space is reused by the database; the file itself doesn't shrink.
   */
  compactSnapshots(): number {
    const ids = this.db.prepare("SELECT id FROM bookings").all() as { id: number }[];
    const del = this.db.prepare("DELETE FROM snapshots WHERE id = ?");
    let deleted = 0;
    for (const { id } of ids) {
      const rows = this.db.prepare("SELECT id, source, data, error FROM snapshots WHERE booking_id = ? ORDER BY id").iterate(id) as Iterable<{
        id: number; source: string; data: string | null; error: string | null;
      }>;
      const doomed: number[] = [];
      let runKey: string | null = null;
      let middle: number | null = null; // the last row of the run so far, deleted if the run continues
      for (const r of rows) {
        const k = snapshotKey(r.source, r.data, r.error);
        if (k === runKey) {
          if (middle !== null) doomed.push(middle);
          middle = r.id;
        } else {
          runKey = k;
          middle = null;
        }
      }
      if (doomed.length) {
        this.db.exec("BEGIN");
        for (const d of doomed) del.run(d);
        this.db.exec("COMMIT");
        deleted += doomed.length;
      }
    }
    return deleted;
  }

  private toTracked(r: BookingRow, access: BookingAccess): TrackedBooking {
    const latest = this.snapshots(r.id, access.since, 1)[0] ?? null;
    const prevRow = latest
      ? (this.db
          .prepare(
            // Same data source only: switching simulated <-> live isn't a change at the port (D-039).
            "SELECT id, fetched_at, source, data, error FROM snapshots WHERE booking_id = ? AND id < ? AND id > ? AND source = ? AND data IS NOT NULL ORDER BY id DESC LIMIT 1",
          )
          .get(r.id, latest.id, access.since, latest.source) as SnapshotRow | undefined)
      : undefined;
    return {
      id: r.id,
      carrierCode: r.carrier_code,
      bookingNumber: r.booking_number,
      createdAt: r.created_at,
      access,
      latest,
      previous: prevRow ? toStored(prevRow) : null,
    };
  }
}

/** What a reading says, without when it was taken: equal keys mean nothing changed. */
function snapshotKey(source: string, data: string | null, error: string | null): string {
  return `${source}\u0000${error ?? ""}\u0000${(data ?? "").replace(/"fetchedAt":"[^"]*",?/g, "")}`;
}

function toStored(r: SnapshotRow): StoredSnapshot {
  return {
    id: r.id,
    fetchedAt: r.fetched_at,
    source: r.source,
    data: r.data ? (JSON.parse(r.data) as PortBookingSnapshot) : null,
    error: r.error,
  };
}

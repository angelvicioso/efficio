import type { TrackedBooking } from "@/lib/bookings";
import { bookingExceptions, worstSeverity, type ExceptionOptions, type Severity } from "./exceptions";

/**
 * Calendar view (S-065): each booking's key dates, grouped so bookings on the same vessel with
 * the same date show as one entry. All days are Houston days (terminal local time).
 */
export type CalendarKind =
  | "RECEIVING_OPENS"
  | "CARGO_CUTOFF"
  | "REEFER_CUTOFF"
  | "HAZMAT_CUTOFF"
  | "VESSEL_DEPARTS"
  | "FREE_TIME_ENDS"
  | "DETENTION_STARTS";

export const CALENDAR_KINDS: Record<CalendarKind, { label: string; short: string; explain: string }> = {
  RECEIVING_OPENS: { label: "Receiving opens", short: "Opens", explain: "The terminal starts accepting full containers for the vessel." },
  CARGO_CUTOFF: { label: "Cargo cutoff", short: "Cutoff", explain: "Last time to deliver full containers to the terminal." },
  REEFER_CUTOFF: { label: "Reefer cutoff", short: "Reefer", explain: "Last time to deliver refrigerated containers." },
  HAZMAT_CUTOFF: { label: "Hazmat cutoff", short: "Hazmat", explain: "Last time to deliver hazardous cargo." },
  VESSEL_DEPARTS: { label: "Vessel departs", short: "Departs", explain: "The vessel's expected departure." },
  FREE_TIME_ENDS: { label: "Storage free time ends", short: "Free time", explain: "Containers at the terminal start paying storage after this." },
  DETENTION_STARTS: { label: "Detention starts", short: "Detention", explain: "Empties picked up and not yet delivered start paying carrier detention after this (your free days, Preferences → Rates)." },
};

export interface CalendarBookingRef {
  id: number;
  bookingNumber: string;
  severity: Severity | null;
  /** Containers this date applies to, when it's about specific containers. */
  containers?: number;
}

export interface CalendarEvent {
  /** Houston day, YYYY-MM-DD. */
  day: string;
  at: string;
  kind: CalendarKind;
  vesselId: string | null;
  vesselName: string | null;
  bookings: CalendarBookingRef[];
  /** Worst exception among the bookings, for color. */
  severity: Severity | null;
}

const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" });

/** "2026-12-18": the Houston calendar day of an instant. */
export function houstonDay(iso: string | Date): string {
  return dayFmt.format(typeof iso === "string" ? new Date(iso) : iso);
}

const isReeferType = (t: string) => /^\d{2}R/i.test(t.trim());

export function calendarEvents(bookings: TrackedBooking[], now: Date = new Date(), ex: ExceptionOptions = {}): CalendarEvent[] {
  const freeDays = ex.detentionFreeDays ?? 3;
  const groups = new Map<string, CalendarEvent>();
  const add = (b: TrackedBooking, sev: Severity | null, kind: CalendarKind, at: string | null | undefined, containers?: number) => {
    if (!at || Number.isNaN(Date.parse(at))) return;
    const snap = b.latest?.data;
    const vesselId = snap?.vesselVisit?.id ?? null;
    // Container dates (free time, detention) are grouped by day, showing the earliest time.
    const day = houstonDay(at);
    const key = `${kind}|${containers ? day : at}|${vesselId ?? `b${b.id}`}`;
    let g = groups.get(key);
    if (!g) {
      g = { day, at, kind, vesselId, vesselName: snap?.vesselVisit?.vesselName ?? null, bookings: [], severity: null };
      groups.set(key, g);
    }
    if (at < g.at) g.at = at;
    const same = g.bookings.find((x) => x.id === b.id);
    if (same) same.containers = (same.containers ?? 0) + (containers ?? 0);
    else g.bookings.push({ id: b.id, bookingNumber: b.bookingNumber, severity: sev, ...(containers ? { containers } : {}) });
    if (sev === "critical" || (sev === "warning" && g.severity !== "critical")) g.severity = sev;
  };

  for (const b of bookings) {
    const snap = b.latest?.data;
    if (!snap || !snap.onFile) continue;
    const sev = worstSeverity(bookingExceptions(b, now, ex));
    const containers = snap.containers ?? [];
    add(b, sev, "RECEIVING_OPENS", snap.receivingOpensAt);
    add(b, sev, "VESSEL_DEPARTS", snap.vesselVisit?.etd);
    const reefer = (snap.equipment ?? []).some((e) => isReeferType(e.sizeType)) || containers.some((c) => isReeferType(c.sizeType) || c.reefer);
    const hazmat = containers.some((c) => c.hazardous === true);
    for (const c of snap.cutoffs) {
      if (c.kind === "cargo") add(b, sev, "CARGO_CUTOFF", c.at);
      else if (c.kind === "reefer" && reefer) add(b, sev, "REEFER_CUTOFF", c.at);
      else if (c.kind === "hazmat" && hazmat) add(b, sev, "HAZMAT_CUTOFF", c.at);
    }
    // Per-container dates, one entry per distinct time.
    const perTime = (kind: CalendarKind, times: (string | null | undefined)[]) => {
      const counts = new Map<string, number>();
      for (const t of times) if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
      for (const [t, n] of counts) add(b, sev, kind, t, n);
    };
    perTime("FREE_TIME_ENDS", containers.filter((c) => c.stage === "FULL_AT_TERMINAL").map((c) => c.lastFreeDay));
    perTime(
      "DETENTION_STARTS",
      containers
        .filter((c) => c.stage === "EMPTY_PICKED_UP" && c.emptyPickedUpAt)
        .map((c) => new Date(Date.parse(c.emptyPickedUpAt!) + freeDays * 24 * 60 * 60 * 1000).toISOString()),
    );
  }
  return [...groups.values()].sort((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind));
}

/** The weeks (Sunday first) covering a month, as Houston days. `month` is "YYYY-MM". */
export function monthGrid(month: string): string[][] {
  const [y, m] = month.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const start = new Date(first);
  start.setUTCDate(1 - first.getUTCDay());
  const weeks: string[][] = [];
  const d = new Date(start);
  do {
    const week: string[] = [];
    for (let i = 0; i < 7; i++) {
      week.push(d.toISOString().slice(0, 10));
      d.setUTCDate(d.getUTCDate() + 1);
    }
    weeks.push(week);
  } while (d.getUTCMonth() === m - 1);
  return weeks;
}

/** "2026-12" → "2027-01" (delta +1) or "2026-11" (delta -1). */
export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

export function isMonth(s: string | undefined): s is string {
  return !!s && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}

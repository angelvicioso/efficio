import type { TrackedBooking } from "@/lib/bookings";
import { carrierName } from "./carriers";
import { detentionFor } from "./exposure";
import { houstonDay } from "./calendar";
import { cargoCutoff } from "./status";
import type { Container } from "./types";
import type { Rates } from "./rates";

/**
 * Activity and cost over a company's tracked containers (S-067), for questions like "how many
 * days on average have we held containers?" or "what did detention cost us per carrier?".
 *
 * Built from the port's gate times on each container:
 *  - held (street time): empty picked up → delivered full. This is what carriers charge detention on.
 *  - at terminal (dwell): delivered full → loaded on the vessel.
 * Costs are estimates with the company's own rates (Preferences → Rates): detention and chassis on
 * held days, export storage on rolled containers stored over 7 days.
 */
export type ActivityGroupBy = "carrier" | "vessel" | "month" | "trucker" | "booking";

export interface ActivityOptions {
  /** Houston days, YYYY-MM-DD, inclusive; matched on the container's first gate move. */
  from?: string;
  to?: string;
  carrier?: string;
  vessel?: string;
  groupBy?: ActivityGroupBy;
}

export interface DayStats {
  containers: number;
  average_days: number | null;
  median_days: number | null;
  longest_days: number | null;
}

export interface ActivityCost {
  detention: number;
  chassis: number;
  export_storage: number;
  total: number;
}

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const round1 = (n: number) => Math.round(n * 10) / 10;
const billedDays = (ms: number) => Math.max(0, Math.ceil(ms / DAY));
const is53 = (c: Container) => /^5/.test(c.sizeType) || /53/.test(c.sizeType);

export function dayStats(values: number[]): DayStats {
  if (values.length === 0) return { containers: 0, average_days: null, median_days: null, longest_days: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    containers: values.length,
    average_days: round1(values.reduce((s, v) => s + v, 0) / values.length),
    median_days: round1(median),
    longest_days: round1(sorted[sorted.length - 1]),
  };
}

interface Row {
  booking: TrackedBooking;
  c: Container;
  carrier: string;
  vessel: string | null;
  cutoff: string | null;
  bookedVessel: string | null;
  firstMove: string;
}

/** Everything we can say about one container's time and cost. */
function measure(r: Row, rates: Rates | null, now: number) {
  const { c } = r;
  const out = c.emptyPickedUpAt ? Date.parse(c.emptyPickedUpAt) : null;
  const inn = c.fullGateInAt ? Date.parse(c.fullGateInAt) : null;
  const loaded = c.loadedAt ? Date.parse(c.loadedAt) : null;
  const heldMs = out !== null ? (inn ?? now) - out : null;
  const dwellMs = inn !== null ? (loaded ?? now) - inn : null;
  const rolled = !!(c.plannedVessel && r.bookedVessel && c.plannedVessel.id !== r.bookedVessel && c.stage !== "LOADED_ON_VESSEL");
  let detention = 0;
  let chassis = 0;
  let storage = 0;
  if (rates && heldMs !== null) {
    const days = billedDays(heldMs);
    detention = detentionFor(days, rates);
    if (rates.chassisPerDay > 0) chassis = Math.max(0, days - rates.chassisFreeDays) * rates.chassisPerDay;
  }
  if (rates && rolled && inn !== null) {
    storage = Math.floor((now - inn) / WEEK) * (is53(c) ? rates.exportStorage53 : rates.exportStorage);
  }
  const cutoff = r.cutoff ? Date.parse(r.cutoff) : null;
  return {
    heldDays: heldMs !== null ? heldMs / DAY : null,
    heldDone: heldMs !== null && inn !== null,
    dwellDays: dwellMs !== null ? dwellMs / DAY : null,
    dwellDone: dwellMs !== null && loaded !== null,
    beforeCutoffHours: inn !== null && cutoff !== null ? (cutoff - inn) / 3_600_000 : null,
    rolled,
    held: (c.holds?.length ?? 0) > 0,
    cost: { detention, chassis, export_storage: storage, total: detention + chassis + storage },
  };
}

const addCost = (a: ActivityCost, b: ActivityCost): ActivityCost => ({
  detention: a.detention + b.detention,
  chassis: a.chassis + b.chassis,
  export_storage: a.export_storage + b.export_storage,
  total: a.total + b.total,
});
const ZERO: ActivityCost = { detention: 0, chassis: 0, export_storage: 0, total: 0 };
const roundCost = (c: ActivityCost): ActivityCost => ({
  detention: Math.round(c.detention),
  chassis: Math.round(c.chassis),
  export_storage: Math.round(c.export_storage),
  total: Math.round(c.total),
});

function summarize(rows: Row[], rates: Rates | null, now: number) {
  const m = rows.map((r) => ({ r, ...measure(r, rates, now) }));
  const heldDone = m.filter((x) => x.heldDone).map((x) => x.heldDays!);
  const heldOpen = m.filter((x) => x.heldDays !== null && !x.heldDone).map((x) => x.heldDays!);
  const heldAll = [...heldDone, ...heldOpen];
  const free = rates?.detentionFreeDays ?? null;
  const dwellDone = m.filter((x) => x.dwellDone).map((x) => x.dwellDays!);
  const dwellOpen = m.filter((x) => x.dwellDays !== null && !x.dwellDone).map((x) => x.dwellDays!);
  const timed = m.filter((x) => x.beforeCutoffHours !== null).map((x) => x.beforeCutoffHours!);
  const cost = m.reduce((s, x) => addCost(s, x.cost), ZERO);
  const bookings = new Set(rows.map((r) => r.booking.id)).size;
  return {
    bookings,
    containers: rows.length,
    picked_up_empty: m.filter((x) => x.heldDays !== null).length,
    delivered_full: m.filter((x) => x.r.c.fullGateInAt).length,
    loaded_on_vessel: m.filter((x) => x.r.c.stage === "LOADED_ON_VESSEL").length,
    held_empty_to_delivered: {
      all: dayStats(heldAll),
      delivered: dayStats(heldDone),
      still_out: dayStats(heldOpen),
      ...(free !== null
        ? {
            free_days: free,
            within_free_days: heldAll.filter((d) => Math.ceil(d) <= free).length,
            over_free_days: heldAll.filter((d) => Math.ceil(d) > free).length,
          }
        : {}),
    },
    at_terminal_delivered_to_loaded: { loaded: dayStats(dwellDone), still_waiting: dayStats(dwellOpen) },
    delivery_vs_cargo_cutoff: {
      containers: timed.length,
      average_hours_before_cutoff: timed.length ? Math.round(timed.reduce((s, v) => s + v, 0) / timed.length) : null,
      delivered_after_cutoff: timed.filter((h) => h < 0).length,
      delivered_last_24_hours: timed.filter((h) => h >= 0 && h < 24).length,
    },
    rolled_containers: m.filter((x) => x.rolled).length,
    containers_on_hold_now: m.filter((x) => x.held).length,
    ...(rates
      ? {
          estimated_cost_usd: roundCost(cost),
          ...(rows.length ? { estimated_cost_per_container_usd: Math.round(cost.total / rows.length) } : {}),
        }
      : {}),
  };
}

const groupKey = (r: Row, by: ActivityGroupBy): string => {
  switch (by) {
    case "carrier":
      return r.carrier;
    case "vessel":
      return r.vessel ?? "No vessel yet";
    case "month":
      return r.firstMove.slice(0, 7);
    case "trucker":
      return r.c.trucker ?? "Not reported";
    case "booking":
      return r.booking.bookingNumber;
  }
};

export function activityStats(bookings: TrackedBooking[], rates: Rates | null, now: Date = new Date(), opts: ActivityOptions = {}) {
  const t = now.getTime();
  const q = (s?: string) => s?.trim().toLowerCase() || null;
  const carrier = q(opts.carrier);
  const vessel = q(opts.vessel);
  const rows: Row[] = [];
  for (const b of bookings) {
    const snap = b.latest?.data;
    if (!snap?.onFile) continue;
    const cName = `${carrierName(b.carrierCode)} (${b.carrierCode})`;
    if (carrier && !cName.toLowerCase().includes(carrier)) continue;
    const vName = snap.vesselVisit?.vesselName ?? null;
    if (vessel && !(vName ?? "").toLowerCase().includes(vessel)) continue;
    for (const c of snap.containers ?? []) {
      const first = c.emptyPickedUpAt ?? c.fullGateInAt ?? c.loadedAt;
      if (!first) continue;
      const day = houstonDay(first);
      if (opts.from && day < opts.from) continue;
      if (opts.to && day > opts.to) continue;
      rows.push({ booking: b, c, carrier: cName, vessel: vName, cutoff: cargoCutoff(snap), bookedVessel: snap.vesselVisit?.id ?? null, firstMove: day });
    }
  }
  const result = {
    period: { from: opts.from ?? (rows.length ? rows.map((r) => r.firstMove).sort()[0] : null), to: opts.to ?? houstonDay(now) },
    ...summarize(rows, rates, t),
  };
  if (!opts.groupBy) return result;
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const k = groupKey(r, opts.groupBy);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return {
    ...result,
    group_by: opts.groupBy,
    groups: [...groups.entries()]
      .sort((a, b) => (opts.groupBy === "month" ? a[0].localeCompare(b[0]) : b[1].length - a[1].length || a[0].localeCompare(b[0])))
      .map(([key, rs]) => {
        const s = summarize(rs, rates, t);
        return {
          [opts.groupBy!]: key,
          bookings: s.bookings,
          containers: s.containers,
          average_days_held: s.held_empty_to_delivered.all.average_days,
          over_free_days: "over_free_days" in s.held_empty_to_delivered ? s.held_empty_to_delivered.over_free_days : undefined,
          average_days_at_terminal: s.at_terminal_delivered_to_loaded.loaded.average_days,
          delivered_after_cutoff: s.delivery_vs_cargo_cutoff.delivered_after_cutoff,
          ...(s.estimated_cost_usd ? { estimated_cost_usd: s.estimated_cost_usd.total } : {}),
        };
      }),
  };
}

export const ACTIVITY_NOTES = [
  "Counts only bookings your company is tracking now; removed bookings aren't included.",
  "Held = empty picked up until delivered full (what carriers charge detention on). At terminal = delivered until loaded.",
  "Times come from the port's gate records. Containers still out or still waiting count up to now.",
  "Costs are estimates with your company's rates (Preferences → Rates); your carrier contracts may differ. Chassis counts only once a chassis rate is set.",
];

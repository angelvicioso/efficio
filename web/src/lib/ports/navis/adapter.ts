import type { BookingRef, PortAdapter } from "../adapter";
import type { Container, ContainerStage, EquipmentLine, MovedContainer, PortBookingSnapshot } from "@/lib/domain/types";
import { EvpClient } from "./evpClient";
import { aggregateEmpties, type EmptyAvailability, type EmptyUnit } from "@/lib/domain/empties";
import { fetchVesselVisit, lineDates, terminalFor, toIso, type LineDates } from "./vesselVisits";
import { carrierName } from "@/lib/domain/carriers";

/**
 * Live Port Houston adapter over the Navis N4 EVP API (D-010, D-016), built from the field
 * names in Port Houston's real responses (2026-11-25 connection check).
 *
 * Safety (R-017): N4 returns every company's records. Every list below is filtered to an EXACT
 * match on this booking (number + carrier) before anything is kept, and the snapshot's `raw`
 * is a trimmed copy without shipper, consignee or trucker details.
 *
 * Still to confirm with a real booking (the "Test a booking" check on the admin page):
 * that the predicates nbr= / departOrderNbr= / eqoNbr= filter server-side, the gate subType
 * codes, and how often booking.visit is filled in.
 */

type N4Date = number | string | null | undefined;

interface N4BookingItem {
  eqSize?: string | null;
  eqHeight?: string | null;
  eqIsoGroup?: string | null;
  qty?: number | null;
  tally?: number | null;
  sampleEquipTypeId?: string | null;
}

export interface N4Booking {
  nbr?: string | null;
  lineId?: string | null;
  lineScac?: string | null;
  category?: string | null;
  quantity?: number | null;
  tally?: number | null;
  tallyReceive?: number | null;
  pod1Id?: string | null;
  polId?: string | null;
  visit?: { visitId?: string | null; facilityId?: string | null; erd?: N4Date; etd?: N4Date; eta?: N4Date } | null;
  timeEmptyPickup?: N4Date;
  timeBeginReceive?: N4Date;
  timeCargoCutoff?: N4Date;
  timeReeferCutoff?: N4Date;
  timeHazCutoff?: N4Date;
  items?: N4BookingItem[] | null;
  [key: string]: unknown;
}

export interface N4Unit {
  impediments?: { impedimentRoad?: string | null; impedimentVessel?: string | null; impedimentRail?: string | null } | null;
  stopFlags?: { stoppedRoad?: boolean | null; stoppedVessel?: boolean | null; stoppedRail?: boolean | null } | null;
  vgmVerifiedDate?: N4Date;
  contents?: { goodsAndCtrWtKgVerifiedGross?: number | null } | null;
  actualObCvId?: string | null;
  lastFreeDay?: N4Date;
  ufvBilling?: { lastFreeDay?: N4Date; lineLastFreeDay?: N4Date } | null;
  extras?: { dwellDays?: number | null } | null;
  requiresPower?: boolean | null;
  reefer?: { isPowered?: boolean | null; reeferRequirement?: { rfreqTempRequiredC?: number | null } | null } | null;
  isHazardous?: boolean | null;
  lastKnownPosition?: { posName?: string | null } | null;
  facility?: string | null;
  facilityId?: string | null;
  unitId?: string | null;
  freightKind?: string | null;
  category?: string | null;
  transitState?: string | null;
  departOrderNbr?: string | null;
  line?: string | null;
  eqtypeId?: string | null;
  intendedObCvId?: string | null;
  timestamps?: { timeIn?: N4Date; timeOfLoading?: N4Date; timeOut?: N4Date } | null;
  [key: string]: unknown;
}

export interface N4GateTransaction {
  subType?: string | null;
  status?: string | null;
  ctrId?: string | null;
  ctrFreightKind?: string | null;
  ctrTypeId?: string | null;
  eqoNbr?: string | null;
  lineId?: string | null;
  trkcoId?: string | null;
  created?: N4Date;
  handled?: N4Date;
  [key: string]: unknown;
}

/** One step of a lookup, for the admin "Test a booking" check. */
export type TraceFn = (line: string) => void;

const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.trim().toUpperCase() === b.trim().toUpperCase();

/**
 * N4 placeholders for "no carrier assigned yet" (GEN_CARRIER, GEN_VESSEL, GEN_TRUCK, ...). They are
 * not vessels, so they must never read as a vessel change (rolled).
 */
export function realCarrier(id: string | null | undefined): string | null {
  const v = id?.trim();
  return v && !/^GEN_/i.test(v) ? v : null;
}

const isEmptyRecord = (u: N4Unit) => (u.freightKind ?? "").toUpperCase() === "MTY";

/** N4 unit transit states, in order. S60+ means loaded on the vessel (or gone with it). */
function stageFromTransit(transitState: string | null | undefined): ContainerStage | null {
  const n = Number(/^S(\d{2})/.exec(transitState ?? "")?.[1]);
  if (!n) return null;
  if (n >= 60) return "LOADED_ON_VESSEL";
  if (n >= 30) return "FULL_AT_TERMINAL";
  return null;
}

/** Gate move direction. N4 subtypes: "DM" = deliver empty (empty out), "RE" = receive export (full in). */
function gateMove(t: N4GateTransaction): "EMPTY_OUT" | "FULL_IN" | null {
  const sub = (t.subType ?? "").trim().toUpperCase();
  if (sub === "DM") return "EMPTY_OUT";
  if (sub === "RE") return "FULL_IN";
  return null;
}

/** Merge unit records and gate moves into one container list for the booking. */
export function buildContainers(units: N4Unit[], gates: N4GateTransaction[]): Container[] {
  const byId = new Map<string, Container>();
  const get = (id: string, sizeType: string | null | undefined): Container => {
    let c = byId.get(id);
    if (!c) {
      c = { number: id, sizeType: sizeType ?? "", stage: "EMPTY_PICKED_UP", emptyPickedUpAt: null, fullGateInAt: null, loadedAt: null };
      byId.set(id, c);
    }
    if (!c.sizeType && sizeType) c.sizeType = sizeType;
    return c;
  };
  const RANK: Record<ContainerStage, number> = { EMPTY_PICKED_UP: 1, FULL_AT_TERMINAL: 2, LOADED_ON_VESSEL: 3 };
  const raise = (c: Container, stage: ContainerStage) => {
    if (RANK[stage] > RANK[c.stage]) c.stage = stage;
  };

  for (const g of gates) {
    if (!g.ctrId || (g.status && g.status.toUpperCase() === "CANCEL")) continue;
    const move = gateMove(g);
    if (!move) continue;
    const c = get(g.ctrId.trim(), g.ctrTypeId);
    const at = toIso(g.handled) ?? toIso(g.created);
    if (g.trkcoId?.trim()) c.trucker = g.trkcoId.trim();
    if (move === "EMPTY_OUT") c.emptyPickedUpAt ??= at;
    if (move === "FULL_IN") {
      c.fullGateInAt ??= at;
      raise(c, "FULL_AT_TERMINAL");
    }
  }
  // Empty-trip records first, so the full trip's details win. An empty record's planned
  // "vessel" is the truck or a placeholder, never the export vessel.
  const ordered = [...units].sort((a, b) => Number(!isEmptyRecord(a)) - Number(!isEmptyRecord(b)));
  for (const u of ordered) {
    if (!u.unitId) continue;
    const c = get(u.unitId.trim(), u.eqtypeId);
    applyUnit(c, u, raise);
  }
  return [...byId.values()].sort((a, b) => a.number.localeCompare(b.number));
}

/** Merges one unit record into a container: stage, gate-in and load times, details. */
function applyUnit(c: Container, u: N4Unit, raise: (c: Container, s: ContainerStage) => void) {
  const empty = isEmptyRecord(u);
  const stage = stageFromTransit(u.transitState);
  if (stage && !empty) raise(c, stage);
  if (!empty) {
    c.fullGateInAt ??= c.stage !== "EMPTY_PICKED_UP" ? toIso(u.timestamps?.timeIn) : null;
    if (c.stage === "LOADED_ON_VESSEL") c.loadedAt ??= toIso(u.timestamps?.timeOfLoading);
  }
  const d = unitDetails(u);
  if (empty) delete d.plannedVessel;
  Object.assign(c, d);
}

const STAGE_RANK: Record<ContainerStage, number> = { EMPTY_PICKED_UP: 1, FULL_AT_TERMINAL: 2, LOADED_ON_VESSEL: 3 };
const raiseStage = (c: Container, stage: ContainerStage) => {
  if (STAGE_RANK[stage] > STAGE_RANK[c.stage]) c.stage = stage;
};

/** S-064: how many gate-only containers to look up per refresh, to keep the call count small. */
export const MAX_MEMBERSHIP_LOOKUPS = 15;

export type Membership =
  | { result: "confirmed"; record?: N4Unit }
  | { result: "unconfirmed" }
  | { result: "moved"; seenAt: string | null; record?: N4Unit };

/**
 * S-064: does the port still have this container on this booking?
 *
 * Only asked for containers that appear in this booking's gate records but NOT in its current
 * unit records: gate records are permanent history, so a container later moved to another
 * booking keeps showing up here through them. `records` are the port's unit records for this
 * container number (any booking). Records that ended before our gate move (an earlier trip of
 * the same box) are ignored, so an old booking is never mistaken for a move.
 */
export function membershipFromUnits(
  c: Pick<Container, "number" | "emptyPickedUpAt" | "fullGateInAt">,
  records: N4Unit[],
  bookingNumber: string,
  lineId: string | null | undefined,
): Membership {
  const firstGate = [c.emptyPickedUpAt, c.fullGateInAt].filter(Boolean).map((t) => Date.parse(t!)).sort((a, b) => a - b)[0];
  const SLACK = 60 * 60 * 1000;
  const relevant = records.filter((u) => {
    if (!same(u.unitId, c.number)) return false;
    if (firstGate === undefined) return true;
    const tin = toIso(u.timestamps?.timeIn);
    const tout = toIso(u.timestamps?.timeOut);
    // Part of this trip if it started or ended around our first gate move or later: the empty
    // trip's record starts before the pickup (when the empty arrived) and ends at it.
    if (!tin && !tout) return true; // advised but not arrived yet: a current record
    return [tin, tout].some((t) => t && Date.parse(t) >= firstGate - SLACK);
  });
  const ours = (u: N4Unit) => same(u.departOrderNbr, bookingNumber) && (!u.line || !lineId || same(u.line, lineId));
  const timeIn = (u: N4Unit) => toIso(u.timestamps?.timeIn) ?? "";
  const newestFirst = (a: N4Unit, b: N4Unit) => timeIn(b).localeCompare(timeIn(a));
  // The export (full) trip decides. The empty trip only says where the box was picked up: a box
  // picked up empty for this booking can come back full on another one (rolled to a later sailing).
  const fullOurs = relevant.filter((u) => ours(u) && !isEmptyRecord(u)).sort(newestFirst)[0];
  const fullElsewhere = relevant.filter((u) => u.departOrderNbr?.trim() && !ours(u) && !isEmptyRecord(u)).sort(newestFirst)[0];
  if (fullOurs && (!fullElsewhere || timeIn(fullOurs) >= timeIn(fullElsewhere))) return { result: "confirmed", record: fullOurs };
  if (fullElsewhere) return { result: "moved", seenAt: toIso(fullElsewhere.timestamps?.timeIn), record: fullElsewhere };
  if (relevant.some(ours)) return { result: "confirmed" };
  const elsewhere = relevant.filter((u) => u.departOrderNbr?.trim() && !ours(u));
  if (elsewhere.length === 0) return { result: "unconfirmed" };
  const seen = elsewhere.map((u) => toIso(u.timestamps?.timeIn)).filter((t): t is string => !!t).sort();
  return { result: "moved", seenAt: seen[seen.length - 1] ?? null };
}

/**
 * D-053: a moved box's own status on its other booking: stage, vessel (named from its visit) and
 * times. Nothing else from that booking. A failed vessel lookup just leaves the name out.
 */
async function whereNow(client: EvpClient, u: N4Unit, names: Map<string, { name: string | null; voyage: string | null }>): Promise<NonNullable<MovedContainer["now"]>> {
  const stage = stageFromTransit(u.transitState);
  const id = realCarrier(u.actualObCvId) ?? realCarrier(u.intendedObCvId);
  let vessel: { id: string; name: string | null; voyage: string | null } | null = null;
  if (id) {
    if (!names.has(id)) {
      try {
        const v = await fetchVesselVisit(client, id);
        names.set(id, { name: v?.vesName?.trim() || null, voyage: v?.obVyg?.trim() || null });
      } catch {
        names.set(id, { name: null, voyage: null });
      }
    }
    vessel = { id, ...names.get(id)! };
  }
  return {
    stage,
    vessel,
    fullGateInAt: toIso(u.timestamps?.timeIn),
    loadedAt: stage === "LOADED_ON_VESSEL" ? toIso(u.timestamps?.timeOfLoading) : null,
  };
}

/**
 * For the connection check: what the port's records for one container say, without anything
 * from another booking beyond its trip type and stage (R-017).
 */
export function describeRecords(c: Pick<Container, "number">, records: N4Unit[], bookingNumber: string): string {
  const mine = records.filter((u) => same(u.unitId, c.number));
  if (!mine.length) return "no records";
  return mine
    .map((u) => {
      const trip = isEmptyRecord(u) ? "empty trip" : "full trip";
      const where = same(u.departOrderNbr, bookingNumber) ? "this booking" : u.departOrderNbr?.trim() ? "another booking" : "no booking";
      const stage = stageFromTransit(u.transitState);
      const st = u.transitState ? `${u.transitState}${stage === "LOADED_ON_VESSEL" && !isEmptyRecord(u) ? ", loaded" : ""}` : "no state";
      const tin = toIso(u.timestamps?.timeIn);
      return `${trip} on ${where} (${st}${tin ? `, in ${tin.slice(0, 10)}` : ""})`;
    })
    .join("; ");
}

/**
 * S-064: checks the gate-only containers against the port's container records and splits them
 * into kept (possibly marked "not confirmed yet") and moved to another booking.
 */
export async function checkMembership(
  client: EvpClient,
  containers: Container[],
  unitsOnBooking: N4Unit[],
  bookingNumber: string,
  lineId: string | null | undefined,
  trace: TraceFn = () => {},
): Promise<{ containers: Container[]; movedOff: MovedContainer[]; checks: { container: string; result: string }[] }> {
  // Containers with a full-trip record on this booking are settled. The rest (gate records only,
  // or only the empty trip's record) are looked up by container number.
  const onBooking = new Set(unitsOnBooking.filter((u) => !isEmptyRecord(u)).map((u) => u.unitId?.trim().toUpperCase()).filter(Boolean));
  const gateOnly = containers.filter((c) => !onBooking.has(c.number.toUpperCase()));
  if (gateOnly.length === 0) {
    trace("Booking check (S-064): every container has a current full-trip record on this booking ✓");
    return { containers, movedOff: [], checks: [] };
  }
  const kept: Container[] = containers.filter((c) => onBooking.has(c.number.toUpperCase()));
  const movedOff: MovedContainer[] = [];
  const checks: { container: string; result: string }[] = [];
  let narrowed = true;
  let failed = 0;
  const visitNames = new Map<string, { name: string | null; voyage: string | null }>();
  for (const [i, c] of gateOnly.entries()) {
    if (i >= MAX_MEMBERSHIP_LOOKUPS) {
      kept.push({ ...c, bookingUnconfirmed: true });
      checks.push({ container: c.number, result: "not checked (limit)" });
      continue;
    }
    let m: Membership;
    try {
      const all = await client.query<N4Unit>("inventory/units", { predicate: `unitId=${c.number}`, maxPages: 1 });
      if (all.some((u) => !same(u.unitId, c.number))) narrowed = false;
      m = membershipFromUnits(c, all, bookingNumber, lineId);
      trace(`  ${c.number}: ${describeRecords(c, all, bookingNumber)} → ${m.result}${m.result === "confirmed" && m.record ? " (status from its full trip)" : ""}`);
    } catch {
      failed++;
      m = { result: "unconfirmed" };
    }
    checks.push({ container: c.number, result: m.result });
    if (m.result === "moved") {
      movedOff.push({
        number: c.number,
        sizeType: c.sizeType,
        emptyPickedUpAt: c.emptyPickedUpAt,
        fullGateInAt: c.fullGateInAt,
        seenOnOtherBookingAt: m.seenAt,
        ...(m.record ? { now: await whereNow(client, m.record, visitNames) } : {}),
      });
    } else if (m.result === "confirmed" && m.record) {
      // Found its full-trip record: take its status (at terminal, loaded) and details.
      const merged = { ...c };
      applyUnit(merged, m.record, raiseStage);
      kept.push(merged);
    } else {
      kept.push(m.result === "unconfirmed" ? { ...c, bookingUnconfirmed: true } : c);
    }
  }
  const count = (r: string) => checks.filter((x) => x.result === r).length;
  trace(
    `Booking check (S-064): ${gateOnly.length} container(s) without a full-trip record here → ${count("confirmed")} confirmed, ` +
      `${count("moved")} moved to another booking, ${count("unconfirmed")} not confirmable yet` +
      (count("not checked (limit)") ? `, ${count("not checked (limit)")} not checked (limit ${MAX_MEMBERSHIP_LOOKUPS})` : "") +
      (failed ? `, ${failed} lookup(s) failed ✗` : "") +
      (narrowed ? "" : " (the unitId= filter didn't narrow results server-side; extras ignored)"),
  );
  kept.sort((a, b) => a.number.localeCompare(b.number));
  return { containers: kept, movedOff, checks };
}

/**
 * Extra container details from an N4 unit (S-051 to S-059). A field is only set when the
 * unit record has it, so missing data never raises an exception (undefined = not reported).
 */
export function unitDetails(u: N4Unit): Partial<Container> {
  const d: Partial<Container> = {};
  if (u.impediments !== undefined || u.stopFlags !== undefined) {
    const holds = [u.impediments?.impedimentRoad, u.impediments?.impedimentVessel, u.impediments?.impedimentRail]
      .filter((h): h is string => typeof h === "string" && h.trim() !== "")
      .map((h) => h.trim());
    if (u.stopFlags?.stoppedVessel) holds.push("Stopped for vessel");
    if (u.stopFlags?.stoppedRoad) holds.push("Stopped for road");
    d.holds = [...new Set(holds)];
  }
  if ("vgmVerifiedDate" in u) d.vgmVerifiedAt = toIso(u.vgmVerifiedDate);
  if (u.contents && "goodsAndCtrWtKgVerifiedGross" in u.contents) d.vgmKg = u.contents.goodsAndCtrWtKgVerifiedGross ?? null;
  // The vessel it's loaded on, else the one it's planned for; placeholders aren't vessels.
  const planned = realCarrier(u.actualObCvId) ?? realCarrier(u.intendedObCvId);
  if (planned) d.plannedVessel = { id: planned, name: null };
  if (u.ufvBilling || "lastFreeDay" in u) d.lastFreeDay = toIso(u.ufvBilling?.lastFreeDay) ?? toIso(u.lastFreeDay) ?? toIso(u.ufvBilling?.lineLastFreeDay);
  if (typeof u.extras?.dwellDays === "number") d.dwellDays = u.extras.dwellDays;
  if ("requiresPower" in u) {
    d.reefer = u.requiresPower ? { tempC: u.reefer?.reeferRequirement?.rfreqTempRequiredC ?? null, powered: u.reefer?.isPowered ?? null } : null;
  }
  if ("isHazardous" in u) d.hazardous = u.isHazardous ?? null;
  if (u.lastKnownPosition?.posName) d.yardPosition = u.lastKnownPosition.posName.trim();
  return d;
}

/** Late-gate arrangements on a vessel visit, as readable lines (structure unconfirmed; S-053). */
export function lateGateLines(visit: Record<string, unknown> | null): string[] | undefined {
  const list = visit?.lateArrivals;
  if (!Array.isArray(list)) return undefined;
  return list.map((entry) => {
    if (typeof entry !== "object" || entry === null) return String(entry);
    return Object.entries(entry as Record<string, unknown>)
      .filter(([, v]) => v !== null && v !== "" && typeof v !== "object")
      .map(([k, v]) => `${k}: ${typeof v === "number" && v > 1e11 ? toIso(v) : String(v)}`)
      .join(", ");
  });
}

/** What was booked: per container type from items[], or the booking's overall quantity if items are missing. */
export function equipmentOf(b: N4Booking): EquipmentLine[] {
  const lines = (b.items ?? [])
    .filter((i) => (i.qty ?? 0) > 0)
    .map((i) => ({
      sizeType: i.sampleEquipTypeId?.trim() || [i.eqSize, i.eqHeight, i.eqIsoGroup].filter(Boolean).join(" "),
      quantity: i.qty ?? 0,
    }));
  const itemTotal = lines.reduce((n, l) => n + l.quantity, 0);
  const total = b.quantity ?? 0;
  // Never under-count: if the booking's total is higher than its listed items, show the difference.
  if (total > itemTotal) lines.push({ sizeType: itemTotal ? "other" : "unspecified", quantity: total - itemTotal });
  return lines;
}

function firstBerth(berths: unknown): string | null {
  if (!Array.isArray(berths) || berths.length === 0) return null;
  const b = berths[0];
  if (typeof b === "string") return b;
  if (b && typeof b === "object") {
    const o = b as Record<string, unknown>;
    const v = o.berthId ?? o.berthName ?? o.name ?? o.id;
    return typeof v === "string" ? v : null;
  }
  return null;
}

/** A trimmed copy of what the port sent: booking and vessel facts only, no other parties' details. */
function trimmedRaw(b: N4Booking, visit: Record<string, unknown> | null, units: N4Unit[], gates: N4GateTransaction[]) {
  const pick = <T extends object>(o: T | null | undefined, keys: string[]) =>
    o ? Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, (o as Record<string, unknown>)[k]])) : null;
  return {
    source: "Port Houston (Navis N4)",
    booking: pick(b, ["nbr", "lineId", "lineScac", "category", "quantity", "tally", "tallyReceive", "polId", "pod1Id", "eqStatus", "visit", "timeEmptyPickup", "timeBeginReceive", "timeCargoCutoff", "timeReeferCutoff", "timeHazCutoff", "items"]),
    vesselVisit: pick(visit, ["visitId", "vesName", "facility", "visitPhase", "obVyg", "beginReceive", "cargoCutoff", "reeferCutoff", "hazCutoff", "emptyPickup", "publishedEta", "publishedEtd", "eta", "etd", "ata", "atd", "berths", "lateArrivals", "lines"]),
    containers: units.map((u) =>
      pick(u, ["unitId", "freightKind", "transitState", "eqtypeId", "intendedObCvId", "actualObCvId", "timestamps", "impediments", "stopFlags", "vgmVerifiedDate", "lastFreeDay", "ufvBilling", "requiresPower", "isHazardous", "lastKnownPosition"]),
    ),
    gateMoves: gates.map((g) => pick(g, ["subType", "status", "ctrId", "ctrFreightKind", "ctrTypeId", "trkcoId", "created", "handled"])),
  };
}

/**
 * Port Houston's own 3-letter line codes → carrier SCAC (S-068). Units carry the line code;
 * bookings carry both. To verify with the connection check: unknown codes are shown as they are.
 */
export const LINE_SCAC: Record<string, string> = { MAE: "MAEU", MSC: "MSCU", HLC: "HLCU", HAP: "HLCU", CMA: "CMDU", ONE: "ONEY", EVG: "EGLV", COS: "COSU", YML: "YMLU", ZIM: "ZIMU", HMM: "HDMU" };

/** How many pages of empties one reading may fetch. */
export const EMPTY_MAX_PAGES = 60;

/** One N4 unit as an empty available (or held) at a terminal, or null if it isn't one. */
export function emptyUnitOf(u: N4Unit): EmptyUnit | null {
  if ((u.freightKind ?? "").toUpperCase() !== "MTY") return null;
  const n = Number(/^S(\d{2})/.exec(u.transitState ?? "")?.[1]);
  if (n !== 40) return null; // S40 = in the yard; inbound, departing and gone don't count
  const code = (u.line ?? "").trim().toUpperCase();
  if (!code) return null;
  const facility = [u.facility, u.facilityId, (u as { ufvFacility?: unknown }).ufvFacility].find((x): x is string => typeof x === "string");
  const stopped = !!(u.stopFlags?.stoppedRoad || u.impediments?.impedimentRoad);
  return { line: LINE_SCAC[code] ?? code, sizeType: (u.eqtypeId ?? "").trim(), terminal: terminalFor(facility), onHold: stopped };
}

/** A port booking's carrier as a SCAC: its SCAC field, else its 3-letter line code mapped (LINE_SCAC). */
export function bookingCarrier(b: Pick<N4Booking, "lineScac" | "lineId">): string | null {
  const scac = b.lineScac?.trim().toUpperCase();
  if (scac) return scac;
  const line = b.lineId?.trim().toUpperCase();
  return line ? (LINE_SCAC[line] ?? line) : null;
}

export class NavisPortHoustonAdapter implements PortAdapter {
  readonly source = "navis-evp";
  readonly displayName = "Port Houston (live, Navis N4)";

  constructor(private readonly client: EvpClient = EvpClient.fromEnv()) {}

  async emptyAvailability(): Promise<EmptyAvailability> {
    let complete = true;
    const all = await this.client.query<N4Unit>("inventory/units", {
      predicate: "freightKind=MTY",
      fields: ["unitId", "freightKind", "transitState", "line", "eqtypeId", "facility", "facilityId", "stopFlags", "impediments"],
      maxPages: EMPTY_MAX_PAGES,
      onTruncated: () => (complete = false),
    });
    const units = all.map(emptyUnitOf).filter((x): x is EmptyUnit => x !== null);
    return { source: this.source, fetchedAt: new Date().toISOString(), complete, terminals: aggregateEmpties(units) };
  }

  async findCarriers(bookingNumber: string): Promise<string[]> {
    const number = bookingNumber.trim().toUpperCase();
    const found = await this.client.query<N4Booking>("orders/bookings", { predicate: `nbr=${number}`, maxPages: 1 });
    const scacs = found.filter((b) => same(b.nbr, number)).map(bookingCarrier).filter((x): x is string => !!x);
    return [...new Set(scacs)];
  }

  async lookupBooking(ref: BookingRef, trace: TraceFn = () => {}): Promise<PortBookingSnapshot> {
    const bookingNumber = ref.bookingNumber.trim().toUpperCase();
    const scac = ref.carrierCode.trim().toUpperCase();
    const fetchedAt = new Date().toISOString();

    // 1. The booking: exact number AND carrier (SCAC), never "close enough".
    const candidates = await this.client.query<N4Booking>("orders/bookings", { predicate: `nbr=${bookingNumber}`, maxPages: 1 });
    const sameNumber = candidates.filter((b) => same(b.nbr, bookingNumber));
    const booking = sameNumber.find((b) => bookingCarrier(b) === scac);
    // The carrier(s) the port has for this exact number, so a wrong carrier choice is obvious.
    const others = [...new Set(sameNumber.map((b) => bookingCarrier(b) ?? "no carrier code").filter((c) => c !== scac))];
    trace(
      `Booking: ${candidates.length} record(s) returned for the filter, ${sameNumber.length} with this exact number, ` +
        `${booking ? "1 with this carrier ✓" : `none with this carrier ✗${others.length ? ` (the port has it under ${others.map((o) => (o === "no carrier code" ? o : `${carrierName(o)} (${o})`)).join(", ")})` : ""}`}` +
        (candidates.length > sameNumber.length ? " (the filter didn't narrow results server-side; extras ignored)" : ""),
    );
    if (!booking) {
      return {
        source: this.source,
        bookingNumber,
        onFile: false,
        terminal: null,
        carrierCode: scac,
        vesselVisit: null,
        receivingOpensAt: null,
        cutoffs: [],
        raw: { source: "Port Houston (Navis N4)", found: false, sameNumberOtherCarrier: sameNumber.length > 0 },
        fetchedAt,
      };
    }

    // 2. Its vessel visit, for the receiving window and cutoffs.
    let dates: LineDates | null = null;
    let visitRaw: Record<string, unknown> | null = null;
    const visitId = booking.visit?.visitId?.trim();
    if (visitId) {
      try {
        const visit = await fetchVesselVisit(this.client, visitId);
        if (visit) {
          visitRaw = visit;
          dates = lineDates(visit, booking.lineId);
        }
        trace(`Vessel visit ${visit ? "found ✓" : "not found ✗"} (booking points to a vessel)`);
      } catch (e) {
        trace(`Vessel visit lookup failed ✗: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      trace("Vessel visit: the booking isn't linked to a vessel yet");
    }

    // Booking-level dates override the vessel's when the terminal sets them on the booking.
    const receivingOpensAt = toIso(booking.timeBeginReceive) ?? dates?.receivingOpensAt ?? toIso(booking.visit?.erd) ?? null;
    const cutoffs = [...(dates?.cutoffs ?? [])];
    const override = (kind: "cargo" | "reefer" | "hazmat", v: N4Date) => {
      const at = toIso(v);
      if (!at) return;
      const i = cutoffs.findIndex((c) => c.kind === kind);
      if (i >= 0) cutoffs[i] = { kind, at, setBy: "terminal" };
      else cutoffs.push({ kind, at, setBy: "terminal" });
    };
    override("cargo", booking.timeCargoCutoff);
    override("reefer", booking.timeReeferCutoff);
    override("hazmat", booking.timeHazCutoff);
    trace(`Dates: receiving opens ${receivingOpensAt ? "✓" : "✗"}, cargo cutoff ${cutoffs.some((c) => c.kind === "cargo") ? "✓" : "✗"}`);

    // 3. Its containers: unit records and gate moves, exact booking number (and line) only.
    let units: N4Unit[] = [];
    let gates: N4GateTransaction[] = [];
    let unitsOk = false;
    try {
      const all = await this.client.query<N4Unit>("inventory/units", { predicate: `departOrderNbr=${bookingNumber}`, maxPages: 1 });
      units = all.filter((u) => same(u.departOrderNbr, bookingNumber) && (!u.line || !booking.lineId || same(u.line, booking.lineId)));
      unitsOk = true;
      trace(`Containers (units): ${all.length} returned, ${units.length} on this booking`);
    } catch (e) {
      trace(`Containers (units) lookup failed ✗: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      const all = await this.client.query<N4GateTransaction>("road/gatetransactions", { predicate: `eqoNbr=${bookingNumber}`, maxPages: 2 });
      gates = all.filter((g) => same(g.eqoNbr, bookingNumber) && (!g.lineId || !booking.lineId || same(g.lineId, booking.lineId)));
      const kinds = [...new Set(gates.map((g) => g.subType ?? "?"))].join(", ") || "none";
      trace(`Gate moves: ${all.length} returned, ${gates.length} on this booking (types: ${kinds})`);
    } catch (e) {
      trace(`Gate moves lookup failed ✗: ${e instanceof Error ? e.message : String(e)}`);
    }
    let containers = buildContainers(units, gates);
    // 4. S-064: gate records are permanent, so confirm gate-only containers still belong here.
    let movedOff: MovedContainer[] = [];
    let membershipChecks: { container: string; result: string }[] = [];
    if (unitsOk) {
      ({ containers, movedOff, checks: membershipChecks } = await checkMembership(this.client, containers, units, bookingNumber, booking.lineId, trace));
    }

    return {
      source: this.source,
      bookingNumber,
      onFile: true,
      terminal: dates?.terminal ?? terminalFor(booking.visit?.facilityId),
      carrierCode: scac,
      vesselVisit: dates?.vesselVisit ?? null,
      receivingOpensAt,
      cutoffs,
      equipment: equipmentOf(booking),
      containers,
      tally: { emptiesOut: booking.tally ?? 0, loadsIn: booking.tallyReceive ?? 0 },
      ...(movedOff.length ? { movedOff } : {}),
      ...(visitRaw
        ? {
            vesselProgress: {
              phase: typeof visitRaw.visitPhase === "string" ? visitRaw.visitPhase : null,
              arrivedAt: toIso(visitRaw.ata as N4Date),
              departedAt: toIso(visitRaw.atd as N4Date),
              berth: firstBerth(visitRaw.berths),
            },
            lateGate: lateGateLines(visitRaw),
          }
        : {}),
      raw: { ...trimmedRaw(booking, visitRaw, units, gates), ...(membershipChecks.length ? { bookingChecks: membershipChecks } : {}) },
      fetchedAt,
    };
  }
}

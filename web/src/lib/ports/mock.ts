import type { BookingRef, PortAdapter } from "./adapter";
import type { Container, EquipmentLine, MovedContainer, PortBookingSnapshot, Terminal } from "@/lib/domain/types";
import { containerCheckDigit } from "@/lib/domain/containers";
import { aggregateEmpties, type EmptyAvailability, type EmptyUnit } from "@/lib/domain/empties";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

interface Scenario {
  description: string;
  terminal: Terminal;
  carrierCode: string;
  /** The vessel call; bookings with the same visitId are on the same vessel. */
  visitId: string;
  vesselName: string;
  /** This carrier's voyage number on the vessel. */
  voyage: string;
  /** Offsets from "now", in ms. */
  opensIn: number;
  cargoCutoffIn: number;
  etdIn: number;
  /** What was booked, and how far along the containers are (S-041). */
  equipment: EquipmentLine[];
  pickedUp: number;
  delivered: number;
  loaded?: number;
  /** Per-container extras by index (S-051 to S-059 demos). */
  extras?: Record<number, Partial<Container>>;
  vesselPhase?: string;
  berth?: string;
  lateGate?: string[];
  /** S-064 demo: containers picked up under this booking that the port now has on another one. */
  movedOff?: number;
  /** Hours the vessel's departure moves later on each of the next two refreshes (S-054 demo). */
  etdDriftH?: number;
}

/**
 * Simulated Port Houston data for building and demos until live access is confirmed (S-011).
 * Every date is relative to the current time so each scenario always shows its state.
 * NOTE: the `raw` shape below is Efficio's own placeholder, NOT the real Navis N4 format.
 */
export const MOCK_SCENARIOS: Record<string, Scenario> = {
  HOU1001: { description: "Receiving not open yet", terminal: "BAYPORT", carrierCode: "MSCU", visitId: "MSCAUR548", vesselName: "MSC AURORA", voyage: "FA548W", opensIn: 2 * DAY + 5 * HOUR, cargoCutoffIn: 6 * DAY, etdIn: 8 * DAY, equipment: [{ sizeType: "45G1", quantity: 3 }], pickedUp: 1, delivered: 0 },
  HOU1002: { description: "Receiving open, a container on customs hold", terminal: "BAYPORT", carrierCode: "MAEU", visitId: "MAEHOU247", vesselName: "MAERSK HOUSTON", voyage: "247E", opensIn: -1 * DAY, cargoCutoffIn: 4 * DAY + 3 * HOUR, etdIn: 6 * DAY, equipment: [{ sizeType: "45G1", quantity: 4 }], pickedUp: 4, delivered: 2, vesselPhase: "20INBOUND",
    extras: { 1: { holds: ["Customs exam"] }, 2: { appointment: { at: "+20h", ref: "APT-55102" } }, 3: { appointment: { at: "+26h", ref: "APT-55117" } } } },
  HOU1003: { description: "Closing soon, containers outstanding", terminal: "BARBOURS_CUT", carrierCode: "HLCU", visitId: "HAMEXP033", vesselName: "HAMBURG EXPRESS", voyage: "033W", opensIn: -4 * DAY, cargoCutoffIn: 20 * HOUR, etdIn: 2 * DAY, equipment: [{ sizeType: "22G1", quantity: 3 }], pickedUp: 2, delivered: 1, vesselPhase: "40WORKING", berth: "BCT Berth 3",
    lateGate: ["Late arrivals accepted until 4 hours after cargo cutoff, with Hapag-Lloyd approval"], extras: { 0: { vgmVerifiedAt: null }, 1: { bookingUnconfirmed: true } }, movedOff: 1 },
  HOU1004: { description: "Receiving closed, one container missed the cutoff", terminal: "BAYPORT", carrierCode: "CMDU", visitId: "CMATEX0FL", vesselName: "CMA CGM TEXAS", voyage: "0FL3SW1MA", opensIn: -7 * DAY, cargoCutoffIn: -1 * DAY, etdIn: 1 * DAY, equipment: [{ sizeType: "45G1", quantity: 5 }], pickedUp: 5, delivered: 4, loaded: 3, vesselPhase: "40WORKING", berth: "BPT Berth 2",
    extras: { 3: { lastFreeDay: "-6h", dwellDays: 5 } } },
  HOU1005: { description: "Reefers; cutoff and vessel departure move on refresh", terminal: "BAYPORT", carrierCode: "ONEY", visitId: "ONEGUL012", vesselName: "ONE GULF", voyage: "012W", opensIn: -2 * DAY, cargoCutoffIn: 5 * DAY, etdIn: 7 * DAY, equipment: [{ sizeType: "45R1", quantity: 2 }], pickedUp: 1, delivered: 0, etdDriftH: 24,
    extras: { 0: { reefer: { tempC: -18, powered: null } } } },
  // More bookings on MAERSK HOUSTON, for the vessel view (S-040). HOU1007 is an MSC booking on the
  // same ship (carriers share vessels in alliances), with MSC's own voyage number and cutoff.
  HOU1006: { description: "Another booking on MAERSK HOUSTON, one container rolled", terminal: "BAYPORT", carrierCode: "MAEU", visitId: "MAEHOU247", vesselName: "MAERSK HOUSTON", voyage: "247E", opensIn: -1 * DAY, cargoCutoffIn: 4 * DAY + 3 * HOUR, etdIn: 6 * DAY, equipment: [{ sizeType: "45G1", quantity: 6 }], pickedUp: 3, delivered: 1, vesselPhase: "20INBOUND",
    extras: { 0: { plannedVessel: { id: "MAEHOU251", name: "MAERSK HOUSTON / 251E" } }, 2: { emptyPickedUpAt: "-130h" } } },
  HOU1007: { description: "MSC booking on MAERSK HOUSTON", terminal: "BAYPORT", carrierCode: "MSCU", visitId: "MAEHOU247", vesselName: "MAERSK HOUSTON", voyage: "FX247E", opensIn: -1 * DAY, cargoCutoffIn: 3 * DAY + 15 * HOUR, etdIn: 6 * DAY, equipment: [{ sizeType: "22G1", quantity: 2 }, { sizeType: "45G1", quantity: 1 }], pickedUp: 3, delivered: 3, vesselPhase: "20INBOUND",
    extras: { 2: { hazardous: true } } },
};

/**
 * Any booking number not listed above, or listed under a different carrier, is "not on file",
 * like a booking the carrier hasn't sent yet or one entered with the wrong carrier.
 */
export class MockPortHoustonAdapter implements PortAdapter {
  readonly source = "mock";
  readonly displayName = "Port Houston (simulated)";
  private lookups = new Map<string, number>();

  /** Simulated empties per carrier (S-068): steady by type, drifting a little each hour. */
  async emptyAvailability(now: Date = new Date()): Promise<EmptyAvailability> {
    const hour = Math.floor(now.getTime() / 3_600_000);
    const units: EmptyUnit[] = [];
    for (const [line, base] of Object.entries(MOCK_EMPTIES)) {
      for (const [terminal, scale] of [["BAYPORT", 1], ["BARBOURS_CUT", 0.6]] as const) {
        for (const [sizeType, n] of Object.entries(base)) {
          const drift = Number(serial(`${line}${terminal}${sizeType}${hour}`)) % 9 - 4;
          const count = Math.max(0, Math.round(n * scale) + drift);
          for (let i = 0; i < count; i++) units.push({ line, sizeType, terminal, onHold: i % 23 === 22 });
        }
      }
    }
    return { source: this.source, fetchedAt: now.toISOString(), complete: true, terminals: aggregateEmpties(units) };
  }
  /**
   * Dates are anchored to the first lookup of any booking on the same vessel (rounded to the hour),
   * so refreshes are stable and every booking on a vessel shares one schedule.
   */
  private anchors = new Map<string, number>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async findCarriers(bookingNumber: string): Promise<string[]> {
    const s = MOCK_SCENARIOS[bookingNumber.trim().toUpperCase()];
    return s ? [s.carrierCode] : [];
  }

  async lookupBooking(ref: BookingRef): Promise<PortBookingSnapshot> {
    const key = ref.bookingNumber.trim().toUpperCase();
    const carrierCode = ref.carrierCode.trim().toUpperCase();
    const fetchedAt = this.now();
    const listed = MOCK_SCENARIOS[key];
    const scenario = listed && listed.carrierCode === carrierCode ? listed : undefined;
    const count = (this.lookups.get(key) ?? 0) + 1;
    this.lookups.set(key, count);

    if (!scenario) {
      return {
        source: this.source,
        bookingNumber: key,
        onFile: false,
        terminal: null,
        carrierCode,
        vesselVisit: null,
        receivingOpensAt: null,
        cutoffs: [],
        raw: { mock: true, bookingNumber: key, line: carrierCode, found: false },
        fetchedAt: fetchedAt.toISOString(),
      };
    }

    let t = this.anchors.get(scenario.visitId);
    if (t === undefined) {
      t = Math.floor(fetchedAt.getTime() / HOUR) * HOUR;
      this.anchors.set(scenario.visitId, t);
    }
    // HOU1005 demonstrates change detection (S-020): the cutoff moves 12h earlier on each of the
    // next two lookups, then settles (so frequent automatic refreshes don't push it into the past).
    const drift = key === "HOU1005" ? Math.min(count - 1, 2) * 12 * HOUR : 0;
    const etdDrift = scenario.etdDriftH ? Math.min(count - 1, 2) * scenario.etdDriftH * HOUR : 0;
    const anchor = t;
    const at = (offset: number) => new Date(anchor + offset).toISOString();
    const cargoCutoff = at(scenario.cargoCutoffIn - drift);

    return {
      source: this.source,
      bookingNumber: key,
      onFile: true,
      terminal: scenario.terminal,
      carrierCode: scenario.carrierCode,
      vesselVisit: {
        id: scenario.visitId,
        vesselName: scenario.vesselName,
        voyage: scenario.voyage,
        eta: at(scenario.etdIn - 1 * DAY + etdDrift),
        etd: at(scenario.etdIn + etdDrift),
      },
      vesselProgress: {
        phase: scenario.vesselPhase ?? "20INBOUND",
        arrivedAt: scenario.vesselPhase === "40WORKING" ? at(-2 * HOUR) : null,
        departedAt: null,
        berth: scenario.berth ?? null,
      },
      ...(scenario.lateGate ? { lateGate: scenario.lateGate } : {}),
      receivingOpensAt: at(scenario.opensIn),
      cutoffs: [
        { kind: "cargo", at: cargoCutoff, setBy: "terminal" },
        { kind: "reefer", at: cargoCutoff, setBy: "terminal" },
        { kind: "hazmat", at: at(scenario.cargoCutoffIn - drift - 1 * DAY), setBy: "terminal" },
      ],
      equipment: scenario.equipment,
      containers: mockContainers(key, scenario, anchor),
      ...(scenario.movedOff ? { movedOff: mockMoved(key, scenario, anchor) } : {}),
      raw: {
        mock: true,
        scenario: scenario.description,
        equipment: scenario.equipment,
        booking: { number: key, line: scenario.carrierCode, facility: scenario.terminal },
        vesselVisit: { vessel: scenario.vesselName, voyage: scenario.voyage, beginReceive: at(scenario.opensIn), cargoCutoff },
      },
      fetchedAt: fetchedAt.toISOString(),
    };
  }
}

/** S-064 demo: containers picked up under the booking, later moved by the carrier to another one. */
function mockMoved(bookingNumber: string, s: Scenario, anchor: number): MovedContainer[] {
  const prefix = OWNER_PREFIX[s.carrierCode] ?? "XXXU";
  return Array.from({ length: s.movedOff ?? 0 }, (_, i) => {
    const first10 = `${prefix}${serial(`${bookingNumber}-moved-${i}`)}`;
    return {
      number: `${first10}${containerCheckDigit(first10)}`,
      sizeType: s.equipment[0]?.sizeType ?? "",
      emptyPickedUpAt: new Date(anchor - 3 * DAY).toISOString(),
      fullGateInAt: null,
      seenOnOtherBookingAt: new Date(anchor - 1 * DAY).toISOString(),
    };
  });
}

/** Simulated empties by carrier and type at Bayport (Barbours Cut has about 60% of these). */
const MOCK_EMPTIES: Record<string, Record<string, number>> = {
  MAEU: { "45G1": 140, "22G1": 85, "42G1": 40, "45R1": 22 },
  MSCU: { "45G1": 110, "22G1": 120, "42G1": 55, "45R1": 8 },
  HLCU: { "45G1": 48, "22G1": 30, "45R1": 12 },
  CMDU: { "45G1": 62, "22G1": 44, "42G1": 18 },
  ONEY: { "45G1": 6, "22G1": 14, "45R1": 3 },
};

const TRUCKERS = ["Lone Star Drayage", "Gulf Coast Trucking", "Bayou City Haulers"];

/** Container owner prefixes for the simulated carriers. */
const OWNER_PREFIX: Record<string, string> = { MAEU: "MSKU", MSCU: "MSCU", HLCU: "HLXU", CMDU: "CMAU", ONEY: "ONEU" };

/** Stable pseudo-random 6-digit serial from a string. */
function serial(seed: string): string {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return String(h % 1_000_000).padStart(6, "0");
}

/**
 * Simulated containers: the first `pickedUp` are out, the first `delivered` of those are back full
 * at the terminal, the first `loaded` are on the vessel. All event times are in the past.
 */
function mockContainers(bookingNumber: string, s: Scenario, anchor: number): Container[] {
  const types = s.equipment.flatMap((e) => Array.from({ length: e.quantity }, () => e.sizeType));
  const prefix = OWNER_PREFIX[s.carrierCode] ?? "XXXU";
  const opened = anchor + s.opensIn;
  return types.slice(0, s.pickedUp).map((sizeType, i) => {
    const first10 = `${prefix}${serial(`${bookingNumber}-${i}`)}`;
    const delivered = i < s.delivered;
    const loaded = i < (s.loaded ?? 0);
    // Spread events over the past: delivered ones picked up ~2-3 days ago; empties still out were
    // picked up within the last ~1.5 days (inside carrier free time), unless a demo says otherwise.
    const pickup = delivered ? anchor - (3 * DAY - i * 7 * HOUR) : anchor - (36 * HOUR - i * 4 * HOUR);
    const gateIn = Math.max(opened + 2 * HOUR, pickup + 10 * HOUR) + i * HOUR;
    const fullGateInAt = delivered ? new Date(Math.min(gateIn, anchor - HOUR)).toISOString() : null;
    const base: Container = {
      number: `${first10}${containerCheckDigit(first10)}`,
      sizeType,
      stage: loaded ? "LOADED_ON_VESSEL" : delivered ? "FULL_AT_TERMINAL" : "EMPTY_PICKED_UP",
      emptyPickedUpAt: new Date(pickup).toISOString(),
      fullGateInAt,
      loadedAt: loaded ? new Date(anchor - 2 * HOUR + i * 10 * 60_000).toISOString() : null,
      holds: [],
      vgmVerifiedAt: delivered ? fullGateInAt : undefined,
      vgmKg: delivered ? 18_000 + i * 750 : undefined,
      plannedVessel: { id: s.visitId, name: `${s.vesselName} / ${s.voyage}` },
      lastFreeDay: delivered ? new Date(anchor + s.etdIn + DAY).toISOString() : undefined,
      dwellDays: delivered ? Math.max(0, Math.round((anchor - Date.parse(fullGateInAt!)) / DAY)) : undefined,
      hazardous: false,
      trucker: TRUCKERS[i % TRUCKERS.length],
      yardPosition: delivered && !loaded ? `${s.terminal === "BAYPORT" ? "BPT" : "BCT"}-Y${(i % 4) + 1}-${String(10 + i).padStart(3, "0")}` : null,
    };
    const extra = s.extras?.[i] ?? {};
    const rel = (v: string) => new Date(anchor + Number(v.slice(0, -1)) * HOUR).toISOString();
    return {
      ...base,
      ...extra,
      ...(typeof extra.lastFreeDay === "string" && /^[+-]\d+h$/.test(extra.lastFreeDay) ? { lastFreeDay: rel(extra.lastFreeDay) } : {}),
      ...(extra.appointment && /^[+-]\d+h$/.test(extra.appointment.at) ? { appointment: { ...extra.appointment, at: rel(extra.appointment.at) } } : {}),
      ...(typeof extra.emptyPickedUpAt === "string" && /^[+-]\d+h$/.test(extra.emptyPickedUpAt) ? { emptyPickedUpAt: rel(extra.emptyPickedUpAt) } : {}),
    };
  });
}

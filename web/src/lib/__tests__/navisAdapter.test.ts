import { describe, expect, it } from "vitest";
import { EvpClient } from "../ports/navis/evpClient";
import { NavisPortHoustonAdapter, buildContainers } from "../ports/navis/adapter";
import { containerProgress } from "../domain/containers";

const ms = (iso: string) => Date.parse(iso);

// Shapes from Port Houston's real responses (2026-11-25). Each list also contains OTHER companies'
// records, because N4 returns everyone's data: the adapter must keep only this booking's.
const BOOKINGS = [
  { nbr: "MAE1234567", lineId: "MAE", lineScac: "MAEU", category: "EXPRT", quantity: 4, tally: 3, tallyReceive: 2, shipperId: "ACME",
    visit: { visitId: "MHOU", facilityId: "BPT" }, timeCargoCutoff: null,
    items: [{ eqSize: "NOM40", eqHeight: "NOM96", eqIsoGroup: "GP", qty: 4, sampleEquipTypeId: "45G1" }] },
  { nbr: "MAE1234567", lineId: "MSC", lineScac: "MSCU", quantity: 9 }, // same number, other carrier
  { nbr: "OTHER00001", lineId: "MAE", lineScac: "MAEU", quantity: 50, shipperId: "COMPETITOR" },
];
const VISITS = [
  { visitId: "MHOU", vesName: "MAERSK HOUSTON ", facility: "BPT", obVyg: "247", beginReceive: ms("2026-11-23T20:00:00Z"),
    cargoCutoff: ms("2026-11-28T23:00:00Z"), hazCutoff: ms("2026-11-27T23:00:00Z"), lines: [{ lineId: "MAE", lineOutVoyNbr: "247E" }] },
  { visitId: "XXXX", vesName: "SOMEONE ELSE" },
];
const UNITS = [
  { unitId: "MSKU1111111", departOrderNbr: "MAE1234567", line: "MAE", freightKind: "FCL", transitState: "S60_LOADED", eqtypeId: "4500",
    timestamps: { timeIn: ms("2026-11-24T10:00:00Z"), timeOfLoading: ms("2026-11-25T08:00:00Z") } },
  { unitId: "MSKU2222222", departOrderNbr: "MAE1234567", line: "MAE", freightKind: "FCL", transitState: "S40_YARD", timestamps: { timeIn: ms("2026-11-24T12:00:00Z") } },
  { unitId: "CMPT9999999", departOrderNbr: "OTHER00001", line: "MAE", freightKind: "FCL", transitState: "S40_YARD" },
];
const GATES = [
  { subType: "DM", status: "COMPLETE", ctrId: "MSKU1111111", eqoNbr: "MAE1234567", lineId: "MAE", handled: ms("2026-11-22T09:00:00Z"), shipper: "ACME, INC." },
  { subType: "DM", status: "COMPLETE", ctrId: "MSKU2222222", eqoNbr: "MAE1234567", lineId: "MAE", handled: ms("2026-11-22T11:00:00Z"), shipper: "ACME, INC." },
  { subType: "DM", status: "COMPLETE", ctrId: "MSKU3333333", eqoNbr: "MAE1234567", lineId: "MAE", handled: ms("2026-11-23T11:00:00Z"), shipper: "ACME, INC." },
  { subType: "RE", status: "COMPLETE", ctrId: "MSKU1111111", eqoNbr: "MAE1234567", lineId: "MAE", handled: ms("2026-11-24T10:00:00Z"), shipper: "ACME, INC." },
  { subType: "RE", status: "COMPLETE", ctrId: "CMPT9999999", eqoNbr: "OTHER00001", lineId: "MAE", shipper: "COMPETITOR LLC" },
];

/** A fake N4 that, like a careless API, ignores filters and returns everyone's records. */
function client(opts: { failUnits?: boolean } = {}) {
  const fetchFn = (async (url: string | URL) => {
    const u = String(url);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (u.endsWith("/token")) return json({ access_token: "t", expires_in: 14400 });
    if (u.includes("orders/bookings")) return json({ content: BOOKINGS });
    if (u.includes("vessel/vesselvisits")) return json({ content: VISITS });
    if (u.includes("inventory/units")) return opts.failUnits ? json({}, 500) : json({ content: UNITS });
    if (u.includes("road/gatetransactions")) return json({ content: GATES });
    return json({ content: [] });
  }) as typeof fetch;
  return new EvpClient({ baseUrl: "https://n4.test/v3/evp", tokenUrl: "https://n4.test/token", clientId: "a", clientSecret: "b", operator: "POHA" }, fetchFn);
}

describe("live Port Houston adapter", () => {
  it("maps a booking: vessel, dates, terminal, equipment and containers", async () => {
    const trace: string[] = [];
    const s = await new NavisPortHoustonAdapter(client()).lookupBooking({ carrierCode: "MAEU", bookingNumber: "mae1234567" }, (l) => trace.push(l));
    expect(s.onFile).toBe(true);
    expect(s.terminal).toBe("BAYPORT");
    expect(s.vesselVisit).toMatchObject({ id: "MHOU", vesselName: "MAERSK HOUSTON", voyage: "247E" });
    expect(s.receivingOpensAt).toBe("2026-11-23T20:00:00.000Z");
    expect(s.cutoffs.find((c) => c.kind === "cargo")?.at).toBe("2026-11-28T23:00:00.000Z");
    expect(s.equipment).toEqual([{ sizeType: "45G1", quantity: 4 }]);
    expect(s.containers!.map((c) => [c.number, c.stage])).toEqual([
      ["MSKU1111111", "LOADED_ON_VESSEL"],
      ["MSKU2222222", "FULL_AT_TERMINAL"],
      ["MSKU3333333", "EMPTY_PICKED_UP"],
    ]);
    expect(containerProgress(s)).toEqual({ booked: 4, pickedUp: 3, atTerminal: 2, loaded: 1 });
    expect(trace.join("\n")).toMatch(/didn't narrow results server-side/);
  });

  it("never keeps other companies' records, and strips other parties from the stored copy", async () => {
    const s = await new NavisPortHoustonAdapter(client()).lookupBooking({ carrierCode: "MAEU", bookingNumber: "MAE1234567" });
    const stored = JSON.stringify(s);
    expect(stored).not.toMatch(/OTHER00001|CMPT9999999|COMPETITOR|SOMEONE ELSE/);
    expect(stored).not.toMatch(/ACME|shipper/i); // shipper names are never stored, even this booking's
  });

  it("matches the carrier exactly: same number under another carrier is a different booking", async () => {
    const s = await new NavisPortHoustonAdapter(client()).lookupBooking({ carrierCode: "HLCU", bookingNumber: "MAE1234567" });
    expect(s.onFile).toBe(false);
    expect(s.raw).toMatchObject({ found: false, sameNumberOtherCarrier: true });
  });

  it("still returns the booking and dates if the container lookup fails", async () => {
    const s = await new NavisPortHoustonAdapter(client({ failUnits: true })).lookupBooking({ carrierCode: "MAEU", bookingNumber: "MAE1234567" });
    expect(s.onFile).toBe(true);
    expect(s.cutoffs.length).toBeGreaterThan(0);
    expect(containerProgress(s)).toMatchObject({ booked: 4, pickedUp: 3, atTerminal: 2 }); // terminal tallies fill the gap
  });

  it("ignores cancelled gate moves and empty-container records", () => {
    const c = buildContainers(
      [{ unitId: "AAAU1", freightKind: "MTY", transitState: "S40_YARD" }],
      [{ subType: "RE", status: "CANCEL", ctrId: "AAAU1", eqoNbr: "B" }],
    );
    expect(c.map((x) => x.stage)).toEqual(["EMPTY_PICKED_UP"]);
  });
});

describe("Test a booking report", () => {
  it("shows each step and what Efficio would show", async () => {
    const { runBookingCheck } = await import("../ports/navis/check");
    const report = (await runBookingCheck("MAEU", "MAE1234567", client())).join("\n");
    expect(report).toMatch(/Booking: .*1 with this carrier ✓/);
    expect(report).toContain("Vessel visit found ✓");
    expect(report).toContain("Vessel: MAERSK HOUSTON / 247E (visit MHOU)");
    expect(report).toContain("Containers: 4 booked · 3 picked up (1 not yet) · 2 at terminal · 1 on vessel");
    expect(report).not.toMatch(/COMPETITOR|OTHER00001/);
    expect(report).toContain("Cargo cutoff: Sat, Nov 28, 5:00 PM"); // 23:00 UTC shown in Houston time
    expect(report).toContain("4 × 40' high cube (45G1)");
  });
});

describe("booked quantity", () => {
  it("reads per-type quantities, and falls back to the booking total", async () => {
    const { equipmentOf } = await import("../ports/navis/adapter");
    expect(equipmentOf({ quantity: 4, items: [{ qty: 4, sampleEquipTypeId: "45G1" }] })).toEqual([{ sizeType: "45G1", quantity: 4 }]);
    expect(equipmentOf({ quantity: 3, items: [] })).toEqual([{ sizeType: "unspecified", quantity: 3 }]);
    expect(equipmentOf({ quantity: 5, items: [{ qty: 3, sampleEquipTypeId: "2210" }] })).toEqual([
      { sizeType: "2210", quantity: 3 },
      { sizeType: "other", quantity: 2 },
    ]);
  });

  it("reports how many are not picked up yet", async () => {
    const { remainingToPickUp } = await import("../domain/containers");
    expect(remainingToPickUp({ booked: 6, pickedUp: 3, atTerminal: 1, loaded: 0 })).toBe(3);
    expect(remainingToPickUp({ booked: 1, pickedUp: 1, atTerminal: 0, loaded: 0 })).toBe(0);
  });
});

describe("finding the carrier for a booking number", () => {
  it("returns only carriers of exact-number matches, without duplicates", async () => {
    const found = await new NavisPortHoustonAdapter(client()).findCarriers("mae1234567");
    expect(found.sort()).toEqual(["MAEU", "MSCU"]); // OTHER00001 (another company's booking) is ignored
  });
});

describe("extra container details from N4 units (S-051 to S-059)", () => {
  it("maps holds, VGM, rolled vessel, storage, reefer, hazmat and position", async () => {
    const { unitDetails } = await import("../ports/navis/adapter");
    const d = unitDetails({
      unitId: "MSKU1111111",
      impediments: { impedimentRoad: "CUSTOMS", impedimentVessel: null, impedimentRail: null },
      stopFlags: { stoppedVessel: true, stoppedRoad: false },
      vgmVerifiedDate: null,
      contents: { goodsAndCtrWtKgVerifiedGross: 21000 },
      intendedObCvId: "SOF-GN648W",
      ufvBilling: { lastFreeDay: Date.parse("2026-12-03T00:00:00Z") },
      extras: { dwellDays: 4 },
      requiresPower: true,
      reefer: { isPowered: false, reeferRequirement: { rfreqTempRequiredC: -18 } },
      isHazardous: true,
      lastKnownPosition: { posName: "Y-BPT-A12B-031002" },
    });
    expect(d).toEqual({
      holds: ["CUSTOMS", "Stopped for vessel"],
      vgmVerifiedAt: null,
      vgmKg: 21000,
      plannedVessel: { id: "SOF-GN648W", name: null },
      lastFreeDay: "2026-12-03T00:00:00.000Z",
      dwellDays: 4,
      reefer: { tempC: -18, powered: false },
      hazardous: true,
      yardPosition: "Y-BPT-A12B-031002",
    });
  });

  it("leaves out what the port doesn't report, so it can't raise false alarms", async () => {
    const { unitDetails } = await import("../ports/navis/adapter");
    expect(unitDetails({ unitId: "X" })).toEqual({});
  });

  it("reads late-gate entries as lines without inventing structure", async () => {
    const { lateGateLines } = await import("../ports/navis/adapter");
    expect(lateGateLines({ lateArrivals: [{ lineId: "MSC", lateUntil: Date.parse("2026-11-27T22:00:00Z"), note: null }] })).toEqual([
      "lineId: MSC, lateUntil: 2026-11-27T22:00:00.000Z",
    ]);
    expect(lateGateLines({})).toBeUndefined();
  });

  it("records the trucker from gate moves", async () => {
    const c = buildContainers([], [{ subType: "DM", ctrId: "AAAU1", eqoNbr: "B", trkcoId: "LSTR" }]);
    expect(c[0].trucker).toBe("LSTR");
  });
});

describe("confirming containers still belong to the booking (S-064)", () => {
  const ms2 = (iso: string) => Date.parse(iso);
  /** Like client(), but with extra unit records the per-container lookup can find. */
  function clientWith(extraUnits: unknown[], opts: { failLookup?: boolean } = {}) {
    const calls: string[] = [];
    const fetchFn = (async (url: string | URL) => {
      const u = String(url);
      calls.push(u);
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      if (u.endsWith("/token")) return json({ access_token: "t", expires_in: 14400 });
      if (u.includes("orders/bookings")) return json({ content: BOOKINGS });
      if (u.includes("vessel/vesselvisits")) return json({ content: VISITS });
      if (u.includes("inventory/units")) {
        if (opts.failLookup && decodeURIComponent(u).includes("unitId=")) return json({}, 500);
        return json({ content: [...UNITS, ...extraUnits] });
      }
      if (u.includes("road/gatetransactions")) return json({ content: GATES });
      return json({ content: [] });
    }) as typeof fetch;
    const c = new EvpClient({ baseUrl: "https://n4.test/v3/evp", tokenUrl: "https://n4.test/token", clientId: "a", clientSecret: "b", operator: "POHA" }, fetchFn);
    return { c, calls };
  }
  const lookup = (c: EvpClient, trace?: (l: string) => void) =>
    new NavisPortHoustonAdapter(c).lookupBooking({ carrierCode: "MAEU", bookingNumber: "MAE1234567" }, trace);

  it("moves a container off the booking when the port now has it on another one", async () => {
    // MSKU3333333 was picked up empty under MAE1234567 on Nov 23, then came back full under another booking.
    const { c } = clientWith([
      { unitId: "MSKU3333333", departOrderNbr: "SOMEONE999", line: "MAE", freightKind: "FCL", transitState: "S40_YARD", timestamps: { timeIn: ms2("2026-11-25T09:00:00Z") } },
    ]);
    const trace: string[] = [];
    const s = await lookup(c, (l) => trace.push(l));
    expect(s.containers!.map((x) => x.number)).toEqual(["MSKU1111111", "MSKU2222222"]);
    expect(s.movedOff).toMatchObject([
      { number: "MSKU3333333", sizeType: "", emptyPickedUpAt: "2026-11-23T11:00:00.000Z", fullGateInAt: null, seenOnOtherBookingAt: "2026-11-25T09:00:00.000Z" },
    ]);
    expect(trace.join("\n")).toMatch(/1 moved to another booking/);
    // The other booking's number is never kept (it may be another company's, R-017).
    expect(JSON.stringify(s)).not.toContain("SOMEONE999");
  });

  it("keeps a container the port has no current record for, marked not confirmed yet", async () => {
    const { c } = clientWith([]);
    const s = await lookup(c);
    const third = s.containers!.find((x) => x.number === "MSKU3333333")!;
    expect(third.bookingUnconfirmed).toBe(true);
    expect(s.containers!.find((x) => x.number === "MSKU1111111")!.bookingUnconfirmed).toBeUndefined();
    expect(s.movedOff).toBeUndefined();
  });

  it("ignores an older trip of the same container on another booking", async () => {
    const { c } = clientWith([
      { unitId: "MSKU3333333", departOrderNbr: "OLDTRIP001", line: "MAE", transitState: "S70_DEPARTED", timestamps: { timeIn: ms2("2026-10-01T00:00:00Z"), timeOut: ms2("2026-10-05T00:00:00Z") } },
    ]);
    const s = await lookup(c);
    expect(s.movedOff).toBeUndefined();
    expect(s.containers!.find((x) => x.number === "MSKU3333333")!.bookingUnconfirmed).toBe(true);
  });

  it("only looks up containers that are missing from the booking's current records", async () => {
    const { c, calls } = clientWith([]);
    await lookup(c);
    const unitLookups = calls.map(decodeURIComponent).filter((u) => u.includes("unitId="));
    expect(unitLookups).toHaveLength(1);
    expect(unitLookups[0]).toContain("unitId=MSKU3333333");
  });

  it("treats a failed lookup as not confirmed, never as moved", async () => {
    const { c } = clientWith([], { failLookup: true });
    const trace: string[] = [];
    const s = await lookup(c, (l) => trace.push(l));
    expect(s.containers).toHaveLength(3);
    expect(s.movedOff).toBeUndefined();
    expect(trace.join("\n")).toMatch(/1 lookup\(s\) failed/);
  });

  it("decides from the port's records", async () => {
    const { membershipFromUnits } = await import("../ports/navis/adapter");
    const c = { number: "ABCU1234560", emptyPickedUpAt: "2026-11-20T10:00:00.000Z", fullGateInAt: null };
    const rec = (departOrderNbr: string, timeIn?: string, line = "MAE") => ({ unitId: "ABCU1234560", departOrderNbr, line, timestamps: timeIn ? { timeIn: ms2(timeIn) } : {} });
    expect(membershipFromUnits(c, [rec("BK1", "2026-11-22T00:00:00Z")], "BK1", "MAE").result).toBe("confirmed");
    expect(membershipFromUnits(c, [rec("BK2")], "BK1", "MAE")).toMatchObject({ result: "moved", seenAt: null }); // advised for another booking
    expect(membershipFromUnits(c, [rec("BK1", "2026-11-22T00:00:00Z", "MSC")], "BK1", "MAE").result).toBe("moved"); // same number, other carrier
    expect(membershipFromUnits(c, [], "BK1", "MAE")).toEqual({ result: "unconfirmed" });
    expect(membershipFromUnits(c, [{ ...rec("BK2", "2026-11-22T00:00:00Z"), unitId: "OTHER000000" }], "BK1", "MAE")).toEqual({ result: "unconfirmed" });
  });

  it("finds a container known only by its empty trip on the vessel (S-064 follow-up)", async () => {
    const { buildContainers, checkMembership } = await import("../ports/navis/adapter");
    // The booking's records only have the empty trip for this box, planned on the N4 placeholder.
    const emptyTrip = { unitId: "MRSU0425608", departOrderNbr: "BK1", line: "MAE", freightKind: "MTY", transitState: "S70_DEPARTED", intendedObCvId: "GEN_CARRIER", eqtypeId: "22G1", timestamps: { timeIn: ms2("2026-12-20T10:00:00Z") } };
    const gates = [{ ctrId: "MRSU0425608", subType: "DM", eqoNbr: "BK1", ctrTypeId: "22G1", handled: ms2("2026-12-21T10:00:00Z") }];
    const before = buildContainers([emptyTrip], gates);
    expect(before[0].stage).toBe("EMPTY_PICKED_UP");
    expect(before[0].plannedVessel).toBeUndefined(); // GEN_CARRIER is not a vessel
    // Looked up by number: its full trip is loaded on the booked vessel.
    const fullTrip = { unitId: "MRSU0425608", departOrderNbr: "BK1", line: "MAE", freightKind: "FCL", transitState: "S60_LOADED", actualObCvId: "MAEANT650", timestamps: { timeIn: ms2("2026-12-28T10:00:00Z"), timeOfLoading: ms2("2026-12-30T20:39:00Z") } };
    const client = { query: async () => [emptyTrip, fullTrip] } as unknown as EvpClient;
    const r = await checkMembership(client, before, [emptyTrip], "BK1", "MAE");
    expect(r.containers[0]).toMatchObject({ stage: "LOADED_ON_VESSEL", loadedAt: "2026-12-30T20:39:00.000Z", fullGateInAt: "2026-12-28T10:00:00.000Z", plannedVessel: { id: "MAEANT650" } });
    expect(r.containers[0].bookingUnconfirmed).toBeUndefined();
  });

  it("never treats N4 placeholder carriers as a vessel, or lets the empty trip override the full one", async () => {
    const { buildContainers, realCarrier } = await import("../ports/navis/adapter");
    expect(realCarrier("GEN_CARRIER")).toBeNull();
    expect(realCarrier("gen_truck")).toBeNull();
    expect(realCarrier("MAEANT650")).toBe("MAEANT650");
    const full = { unitId: "X1", departOrderNbr: "BK1", freightKind: "FCL", transitState: "S40_YARD", intendedObCvId: "MAEANT650" };
    const empty = { unitId: "X1", departOrderNbr: "BK1", freightKind: "MTY", transitState: "S70_DEPARTED", intendedObCvId: "GEN_TRUCK" };
    for (const order of [[full, empty], [empty, full]]) {
      const [c] = buildContainers(order, []);
      expect(c.stage).toBe("FULL_AT_TERMINAL");
      expect(c.plannedVessel?.id).toBe("MAEANT650");
    }
  });

  it("says which carrier the port has when the chosen one is wrong, and reads line codes without a SCAC", async () => {
    const { bookingCarrier } = await import("../ports/navis/adapter");
    expect(bookingCarrier({ lineScac: "MAEU", lineId: "MAE" })).toBe("MAEU");
    expect(bookingCarrier({ lineScac: null, lineId: "CMA" })).toBe("CMDU");
    expect(bookingCarrier({ lineScac: "", lineId: "XYZ" })).toBe("XYZ");
    expect(bookingCarrier({})).toBeNull();
    const { c } = clientWith([]);
    const trace: string[] = [];
    const s = await new NavisPortHoustonAdapter(c).lookupBooking({ carrierCode: "CMDU", bookingNumber: "MAE1234567" }, (l) => trace.push(l));
    expect(s.onFile).toBe(false);
    expect(trace.join("\n")).toMatch(/none with this carrier ✗ \(the port has it under .*\(MAEU\), .*\(MSCU\)\)/);
  });

  it("moves a box that was picked up empty here but came back full on another booking (rolled)", async () => {
    const { membershipFromUnits, describeRecords } = await import("../ports/navis/adapter");
    const c = { number: "MRSU0425608", emptyPickedUpAt: "2026-11-24T19:28:00.000Z", fullGateInAt: null };
    const emptyHere = { unitId: "MRSU0425608", departOrderNbr: "721755197", line: "MAE", freightKind: "MTY", transitState: "S70_DEPARTED", timestamps: { timeIn: ms2("2026-11-20T10:00:00Z"), timeOut: ms2("2026-11-24T19:28:00Z") } };
    const fullThere = { unitId: "MRSU0425608", departOrderNbr: "OTHER0001", line: "MAE", freightKind: "FCL", transitState: "S60_LOADED", timestamps: { timeIn: ms2("2026-12-28T15:00:00Z") } };
    expect(membershipFromUnits(c, [emptyHere, fullThere], "721755197", "MAE")).toMatchObject({ result: "moved", seenAt: "2026-12-28T15:00:00.000Z" });
    // Only the empty trip known: still ours, status unknown beyond "picked up".
    expect(membershipFromUnits(c, [emptyHere], "721755197", "MAE")).toEqual({ result: "confirmed" });
    // A newer full trip here wins over an older one elsewhere.
    const fullHere = { ...fullThere, departOrderNbr: "721755197", timestamps: { timeIn: ms2("2026-12-29T15:00:00Z") } };
    expect(membershipFromUnits(c, [emptyHere, fullThere, fullHere], "721755197", "MAE").result).toBe("confirmed");
    const text = describeRecords(c, [emptyHere, fullThere], "721755197");
    expect(text).toBe("empty trip on this booking (S70_DEPARTED, in 2026-11-20); full trip on another booking (S60_LOADED, loaded, in 2026-12-28)");
    expect(text).not.toContain("OTHER0001");
  });

  it("shows a moved box's own status and vessel, never the other booking (D-053)", async () => {
    const { checkMembership } = await import("../ports/navis/adapter");
    const c = { number: "MRSU0425608", sizeType: "22G1", stage: "EMPTY_PICKED_UP" as const, emptyPickedUpAt: "2026-11-24T19:28:00.000Z", fullGateInAt: null, loadedAt: null };
    const emptyHere = { unitId: "MRSU0425608", departOrderNbr: "721755197", line: "MAE", freightKind: "MTY", transitState: "S70_DEPARTED", timestamps: { timeIn: ms2("2026-11-20T10:00:00Z"), timeOut: ms2("2026-11-24T19:28:00Z") } };
    const fullThere = { unitId: "MRSU0425608", departOrderNbr: "SECRET0001", line: "MAE", freightKind: "FCL", transitState: "S60_LOADED", actualObCvId: "MAEANT650", shipperId: "SOMEONE", timestamps: { timeIn: ms2("2026-12-28T15:00:00Z"), timeOfLoading: ms2("2026-12-30T20:39:00Z") } };
    const queries: string[] = [];
    const client = {
      query: async (res: string, q: { predicate: string }) => {
        queries.push(`${res}?${q.predicate}`);
        if (res === "vessel/vesselvisits") return [{ visitId: "MAEANT650", vesName: "MAERSK ANTARES  ", obVyg: "650W" }];
        return [emptyHere, fullThere];
      },
    } as unknown as EvpClient;
    const r = await checkMembership(client, [c], [emptyHere], "721755197", "MAE");
    expect(r.containers).toHaveLength(0);
    expect(r.movedOff[0].now).toEqual({ stage: "LOADED_ON_VESSEL", vessel: { id: "MAEANT650", name: "MAERSK ANTARES", voyage: "650W" }, fullGateInAt: "2026-12-28T15:00:00.000Z", loadedAt: "2026-12-30T20:39:00.000Z" });
    expect(JSON.stringify(r)).not.toMatch(/SECRET0001|SOMEONE/);
    expect(queries).toContain("vessel/vesselvisits?visitId=MAEANT650");
  });
});


import { describe, expect, it } from "vitest";
import { openDb } from "../db";
import { aggregateEmpties, changeSince, emptiesFor, equipmentColumns, type EmptyAvailability } from "../domain/empties";
import { EmptiesService } from "../emptiesService";
import { MockPortHoustonAdapter } from "../ports/mock";
import { NavisPortHoustonAdapter, emptyUnitOf } from "../ports/navis/adapter";
import { EvpClient } from "../ports/navis/evpClient";
import type { PortAdapter } from "../ports/adapter";

describe("empties per carrier (S-068)", () => {
  it("counts available and held empties per terminal, carrier and type", () => {
    const t = aggregateEmpties([
      { line: "MAEU", sizeType: "45G1", terminal: "BAYPORT", onHold: false },
      { line: "MAEU", sizeType: "4510", terminal: "BAYPORT", onHold: false }, // old ISO code, same type
      { line: "MAEU", sizeType: "22G1", terminal: "BAYPORT", onHold: true },
      { line: "MSCU", sizeType: "22G1", terminal: "BARBOURS_CUT", onHold: false },
    ]);
    expect(t).toEqual([
      { terminal: "BAYPORT", lines: [{ line: "MAEU", types: { "40' high cube": 2 }, available: 2, onHold: 1 }] },
      { terminal: "BARBOURS_CUT", lines: [{ line: "MSCU", types: { "20' standard": 1 }, available: 1, onHold: 0 }] },
    ]);
    const a: EmptyAvailability = { source: "t", fetchedAt: "x", complete: true, terminals: t };
    expect(emptiesFor(a, "maeu", "45G1")).toEqual([{ terminal: "BAYPORT", count: 2 }]);
    expect(emptiesFor(a, "MAEU", "22G1")).toEqual([]); // the only 20' is held
    expect(equipmentColumns(a)).toEqual({ columns: ["40' high cube", "20' standard"], other: false });
    const before: EmptyAvailability = { ...a, terminals: aggregateEmpties([{ line: "MAEU", sizeType: "45G1", terminal: "BAYPORT", onHold: false }]) };
    expect(changeSince(a, before).get("BAYPORT|MAEU")).toBe(1);
    expect(changeSince(a, before).get("BARBOURS_CUT|MSCU")).toBe(1);
  });

  it("reads N4 units: empties in the yard only, line code to SCAC, holds", () => {
    expect(emptyUnitOf({ unitId: "A", freightKind: "MTY", transitState: "S40_YARD", line: "MAE", eqtypeId: "45G1", facility: "BPT" })).toEqual({ line: "MAEU", sizeType: "45G1", terminal: "BAYPORT", onHold: false });
    expect(emptyUnitOf({ unitId: "B", freightKind: "MTY", transitState: "S40_YARD", line: "XYZ", eqtypeId: "22G1", stopFlags: { stoppedRoad: true } })).toEqual({ line: "XYZ", sizeType: "22G1", terminal: null, onHold: true });
    expect(emptyUnitOf({ unitId: "C", freightKind: "FCL", transitState: "S40_YARD", line: "MAE" })).toBeNull();
    expect(emptyUnitOf({ unitId: "D", freightKind: "MTY", transitState: "S70_DEPARTED", line: "MAE" })).toBeNull();
    expect(emptyUnitOf({ unitId: "E", freightKind: "MTY", transitState: "S20_INBOUND", line: "MAE" })).toBeNull();
  });

  it("asks the live port for empties and says when a reading was cut short", async () => {
    const urls: string[] = [];
    let page = 0;
    const fetchFn = (async (url: string | URL) => {
      const u = String(url);
      urls.push(decodeURIComponent(u));
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (u.endsWith("/token")) return json({ access_token: "t", expires_in: 14400 });
      page++;
      return json({ content: [{ unitId: `U${page}`, freightKind: "MTY", transitState: "S40_YARD", line: "MSC", eqtypeId: "22G1", facility: "BCT" }], paging: { next: `c${page}` } });
    }) as typeof fetch;
    const client = new EvpClient({ baseUrl: "https://n4.test/v3/evp", tokenUrl: "https://n4.test/token", clientId: "a", clientSecret: "b", operator: "POHA" }, fetchFn);
    const a = await new NavisPortHoustonAdapter(client).emptyAvailability();
    expect(urls.some((u) => u.includes("predicate=freightKind=MTY"))).toBe(true);
    expect(a.complete).toBe(false); // the fake always has another page
    expect(a.terminals[0]).toMatchObject({ terminal: "BARBOURS_CUT", lines: [{ line: "MSCU", available: 60 }] });
  });

  it("keeps readings, asks the port at most every 30 minutes, and compares with a day before", async () => {
    const db = openDb(":memory:");
    let now = new Date("2026-12-17T12:00:00Z");
    let calls = 0;
    const mock = new MockPortHoustonAdapter();
    const adapter: PortAdapter = { ...mock, source: "mock", displayName: "m", lookupBooking: mock.lookupBooking, findCarriers: mock.findCarriers, emptyAvailability: async () => (calls++, mock.emptyAvailability(now)) };
    const s = new EmptiesService(db, adapter, () => now);
    await s.refreshIfStale();
    await s.refreshIfStale();
    expect(calls).toBe(1);
    now = new Date("2026-12-18T12:30:00Z");
    await Promise.all([s.refreshIfStale(), s.refreshIfStale()]); // concurrent callers share one call
    expect(calls).toBe(2);
    const r = s.latest();
    expect(r.current?.terminals.length).toBe(2);
    expect(r.dayBefore?.fetchedAt).toBe("2026-12-17T12:00:00.000Z");
  });

  it("records a failed check and keeps showing the last good reading", async () => {
    const db = openDb(":memory:");
    let now = new Date("2026-12-18T12:00:00Z");
    let fail = false;
    const mock = new MockPortHoustonAdapter();
    const adapter: PortAdapter = { source: "x", displayName: "x", lookupBooking: mock.lookupBooking, findCarriers: mock.findCarriers, emptyAvailability: async () => { if (fail) throw new Error("EVP down"); return mock.emptyAvailability(now); } };
    const s = new EmptiesService(db, adapter, () => now);
    await s.refreshIfStale();
    fail = true;
    now = new Date("2026-12-18T13:00:00Z");
    await s.refreshIfStale();
    const r = s.latest();
    expect(r.error).toBe("EVP down");
    expect(r.current).not.toBeNull();
    expect(r.checkedAt).toBe("2026-12-18T13:00:00.000Z");
  });
});

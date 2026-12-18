import { describe, expect, it } from "vitest";
import { calendarEvents, houstonDay, isMonth, monthGrid, shiftMonth } from "../domain/calendar";
import type { TrackedBooking } from "../bookings";
import type { PortBookingSnapshot } from "../domain/types";

const now = new Date("2026-12-10T18:00:00Z");
function booking(id: number, snap: Partial<PortBookingSnapshot>): TrackedBooking {
  const data: PortBookingSnapshot = {
    source: "mock", bookingNumber: `BK${id}`, onFile: true, terminal: "BAYPORT", carrierCode: "MAEU",
    vesselVisit: { id: "V1", vesselName: "MAERSK HOUSTON", voyage: "1", eta: null, etd: "2026-12-20T15:00:00Z" },
    receivingOpensAt: "2026-12-12T14:00:00Z",
    cutoffs: [
      { kind: "cargo", at: "2026-12-18T23:00:00Z", setBy: "terminal" },
      { kind: "reefer", at: "2026-12-18T23:00:00Z", setBy: "terminal" },
      { kind: "hazmat", at: "2026-12-17T23:00:00Z", setBy: "terminal" },
    ],
    equipment: [{ sizeType: "45G1", quantity: 2 }],
    containers: [],
    raw: {}, fetchedAt: now.toISOString(), ...snap,
  };
  return { id, carrierCode: "MAEU", bookingNumber: `BK${id}`, createdAt: now.toISOString(), access: "owner" as unknown as TrackedBooking["access"], latest: { data } as TrackedBooking["latest"], previous: null };
}

describe("calendar (S-065)", () => {
  it("groups bookings on the same vessel and date into one entry", () => {
    const ev = calendarEvents([booking(1, {}), booking(2, {})], now);
    const cutoff = ev.filter((e) => e.kind === "CARGO_CUTOFF");
    expect(cutoff).toHaveLength(1);
    expect(cutoff[0].bookings.map((b) => b.bookingNumber)).toEqual(["BK1", "BK2"]);
    expect(cutoff[0].day).toBe("2026-12-18"); // 23:00 UTC = 5 PM Houston
    expect(ev.map((e) => e.kind)).toEqual(["RECEIVING_OPENS", "CARGO_CUTOFF", "VESSEL_DEPARTS"]);
  });

  it("shows reefer and hazmat cutoffs only for bookings that have them", () => {
    const ev = calendarEvents(
      [booking(1, { equipment: [{ sizeType: "45R1", quantity: 1 }], containers: [{ number: "X", sizeType: "45R1", stage: "FULL_AT_TERMINAL", emptyPickedUpAt: null, fullGateInAt: null, loadedAt: null, hazardous: true }] })],
      now,
    );
    expect(ev.map((e) => e.kind)).toContain("REEFER_CUTOFF");
    expect(ev.map((e) => e.kind)).toContain("HAZMAT_CUTOFF");
  });

  it("adds free time and detention dates per container, using the company's free days", () => {
    const c = (n: string, stage: "EMPTY_PICKED_UP" | "FULL_AT_TERMINAL", extra = {}) => ({ number: n, sizeType: "45G1", stage, emptyPickedUpAt: "2026-12-08T12:00:00Z", fullGateInAt: null, loadedAt: null, ...extra });
    const ev = calendarEvents(
      [booking(1, { containers: [c("A", "EMPTY_PICKED_UP"), c("B", "EMPTY_PICKED_UP"), c("C", "FULL_AT_TERMINAL", { lastFreeDay: "2026-12-22T12:00:00Z" })] })],
      now,
      { detentionFreeDays: 5 },
    );
    const det = ev.find((e) => e.kind === "DETENTION_STARTS")!;
    expect(det.at).toBe("2026-12-13T12:00:00.000Z");
    expect(det.bookings[0].containers).toBe(2);
    expect(ev.find((e) => e.kind === "FREE_TIME_ENDS")!.day).toBe("2026-12-22");
  });

  it("skips bookings the port doesn't have", () => {
    expect(calendarEvents([booking(1, { onFile: false })], now)).toEqual([]);
  });

  it("builds Sunday-first month grids and moves between months", () => {
    const g = monthGrid("2026-12");
    expect(g[0][0]).toBe("2026-11-29");
    expect(g.at(-1)!.at(-1)).toBe("2027-01-02");
    expect(g.every((w) => w.length === 7)).toBe(true);
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(isMonth("2026-13")).toBe(false);
    expect(houstonDay("2026-12-19T03:00:00Z")).toBe("2026-12-18");
  });
});

describe("calendar container dates", () => {
  it("merges a day's detention starts into one entry with the earliest time", () => {
    const c = (n: string, t: string) => ({ number: n, sizeType: "45G1", stage: "EMPTY_PICKED_UP" as const, emptyPickedUpAt: t, fullGateInAt: null, loadedAt: null });
    const ev = calendarEvents([booking(1, { containers: [c("A", "2026-12-08T20:00:00Z"), c("B", "2026-12-08T15:00:00Z")] })], now).filter((e) => e.kind === "DETENTION_STARTS");
    expect(ev).toHaveLength(1);
    expect(ev[0].at).toBe("2026-12-11T15:00:00.000Z");
    expect(ev[0].bookings).toEqual([expect.objectContaining({ bookingNumber: "BK1", containers: 2 })]);
  });
});

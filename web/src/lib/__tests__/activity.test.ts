import { describe, expect, it } from "vitest";
import type { TrackedBooking } from "../bookings";
import type { Container, PortBookingSnapshot } from "../domain/types";
import { activityStats, dayStats } from "../domain/activity";
import { defaultRates } from "../domain/rates";

const now = new Date("2026-12-18T18:00:00Z");
const D = 86_400_000;
const ago = (days: number) => new Date(now.getTime() - days * D).toISOString();
const rates = defaultRates(); // 3 free days, $360/day days 4-6, $465 after

const c = (n: string, o: Partial<Container>): Container => ({ number: n, sizeType: "45G1", stage: "EMPTY_PICKED_UP", emptyPickedUpAt: null, fullGateInAt: null, loadedAt: null, ...o });
function booking(id: number, carrier: string, vessel: string, containers: Container[], cutoff = ago(-2)): TrackedBooking {
  const data: PortBookingSnapshot = {
    source: "test", bookingNumber: `B${id}`, onFile: true, terminal: "BAYPORT", carrierCode: carrier,
    vesselVisit: { id: vessel, vesselName: vessel, voyage: "1", eta: null, etd: ago(-3) },
    receivingOpensAt: ago(10), cutoffs: [{ kind: "cargo", at: cutoff, setBy: "terminal" }], containers, raw: null, fetchedAt: now.toISOString(),
  };
  return { id, carrierCode: carrier, bookingNumber: `B${id}`, createdAt: ago(30), access: { role: "exporter", status: "claimed", via: "party", since: 0 } as unknown as TrackedBooking["access"], latest: { id, fetchedAt: now.toISOString(), source: "test", data, error: null }, previous: null };
}

const list = [
  booking(1, "MAEU", "SHIP A", [
    // Held 2 days, delivered 1 day before cutoff (cutoff 2 days from now ... see below), loaded after 1 day at terminal.
    c("A1", { stage: "LOADED_ON_VESSEL", emptyPickedUpAt: ago(10), fullGateInAt: ago(8), loadedAt: ago(7) }),
    // Held 5 days: 2 days over free → 2 × $360.
    c("A2", { stage: "FULL_AT_TERMINAL", emptyPickedUpAt: ago(9), fullGateInAt: ago(4) }),
  ], ago(5)),
  booking(2, "MSCU", "SHIP B", [
    // Still out 8 days: 3 × $360 + 2 × $465.
    c("B1", { emptyPickedUpAt: ago(8), trucker: "Lone Star" }),
  ]),
];

describe("activity and cost (S-067)", () => {
  it("averages days held from empty pickup to delivery, including containers still out", () => {
    const s = activityStats(list, rates, now);
    expect(s.containers).toBe(3);
    expect(s.held_empty_to_delivered.all).toEqual({ containers: 3, average_days: 5, median_days: 5, longest_days: 8 });
    expect(s.held_empty_to_delivered.delivered.average_days).toBe(3.5);
    expect(s.held_empty_to_delivered.still_out.containers).toBe(1);
    expect(s.held_empty_to_delivered).toMatchObject({ free_days: 3, within_free_days: 1, over_free_days: 2 });
  });

  it("measures time at the terminal and delivery against the cutoff", () => {
    const s = activityStats(list, rates, now);
    expect(s.at_terminal_delivered_to_loaded.loaded).toMatchObject({ containers: 1, average_days: 1 });
    expect(s.at_terminal_delivered_to_loaded.still_waiting).toMatchObject({ containers: 1, average_days: 4 });
    // A1 arrived 3 days before the cutoff, A2 1 day after it.
    expect(s.delivery_vs_cargo_cutoff).toEqual({ containers: 2, average_hours_before_cutoff: 24, delivered_after_cutoff: 1, delivered_last_24_hours: 0 });
  });

  it("estimates detention cost with the company's rates", () => {
    const s = activityStats(list, rates, now);
    expect(s.estimated_cost_usd).toEqual({ detention: 720 + 1080 + 930, chassis: 0, export_storage: 0, total: 2730 });
    expect(s.estimated_cost_per_container_usd).toBe(910);
    const withChassis = activityStats(list, { ...rates, chassisPerDay: 30, chassisFreeDays: 1 }, now);
    expect(withChassis.estimated_cost_usd!.chassis).toBe((1 + 4 + 7) * 30);
  });

  it("leaves costs out for carriers (no rates)", () => {
    expect(activityStats(list, null, now)).not.toHaveProperty("estimated_cost_usd");
  });

  it("filters by period, carrier and vessel, and breaks down by group", () => {
    expect(activityStats(list, rates, now, { from: houston(ago(9)) }).containers).toBe(2);
    expect(activityStats(list, rates, now, { carrier: "maersk" }).containers).toBe(2);
    expect(activityStats(list, rates, now, { vessel: "ship b" }).containers).toBe(1);
    const g = activityStats(list, rates, now, { groupBy: "carrier" }) as unknown as { groups: Record<string, unknown>[] };
    expect(g.groups).toEqual([
      expect.objectContaining({ carrier: "Maersk (MAEU)", containers: 2, average_days_held: 3.5, estimated_cost_usd: 720 }),
      expect.objectContaining({ carrier: "MSC (MSCU)", containers: 1, average_days_held: 8, estimated_cost_usd: 2010 }),
    ]);
    const t = activityStats(list, rates, now, { groupBy: "trucker" }) as unknown as { groups: { trucker: string }[] };
    expect(t.groups.map((x) => x.trucker)).toEqual(["Not reported", "Lone Star"]);
  });

  it("handles no data", () => {
    expect(dayStats([])).toEqual({ containers: 0, average_days: null, median_days: null, longest_days: null });
    expect(activityStats([], rates, now).containers).toBe(0);
  });
});

function houston(iso: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(iso));
}

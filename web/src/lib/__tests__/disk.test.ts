import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSafetyCopies, openDb, pruneSafetyCopies, safetyCopy } from "../db";
import { BookingService } from "../bookings";
import { MockPortHoustonAdapter } from "../ports/mock";
import { AccountService } from "../auth/accounts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "efficio-disk-"));

describe("safety copies don't fill the disk (D-051)", () => {
  it("keeps the newest complete copy plus the new one, and removes cut-short copies", () => {
    const dir = tmp();
    const file = path.join(dir, "efficio.db");
    const db = openDb(file);
    // Three older copies, the newest of them cut short by a full disk.
    const a = safetyCopy(db, "old-a")!;
    fs.utimesSync(a, new Date(Date.now() - 3000), new Date(Date.now() - 3000));
    const b = safetyCopy(db, "old-b")!;
    fs.utimesSync(b, new Date(Date.now() - 2000), new Date(Date.now() - 2000));
    const broken = `${file}.before-v99-broken`;
    fs.writeFileSync(broken, fs.readFileSync(b).subarray(0, 100));
    fs.utimesSync(broken, new Date(Date.now() - 1000), new Date(Date.now() - 1000));
    const unrelated = path.join(dir, "notes.txt");
    fs.writeFileSync(unrelated, "keep me");

    const fresh = safetyCopy(db, "delete-acme")!;
    const left = listSafetyCopies(file).map((c) => path.basename(c.path));
    expect(left).toEqual([path.basename(fresh), path.basename(b)]);
    expect(fs.existsSync(unrelated)).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
    expect(pruneSafetyCopies(file, 1)).toEqual([path.basename(b)]);
  });
});

describe("unchanged readings aren't stored again and again (D-051)", () => {
  async function setup() {
    const db = openDb(":memory:");
    const accounts = new AccountService(db);
    await accounts.setupFirstSuperAdmin({ email: "e@efficio.test", name: "E", password: "correct-horse-battery" });
    const acme = accounts.createOrganization({ name: "Acme", type: "exporter", domains: ["acme.com"] });
    const bookings = new BookingService(db, new MockPortHoustonAdapter());
    const { id } = await bookings.add(acme, { carrierCode: "MAEU", bookingNumber: "HOU1002" });
    const count = () => (db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE booking_id = ?").get(id) as { n: number }).n;
    return { db, acme, bookings, id, count };
  }

  it("keeps a run's first and last reading and updates the last one", async () => {
    const { bookings, acme, id, count } = await setup();
    for (let i = 0; i < 6; i++) await bookings.refresh(acme, id);
    expect(count()).toBe(2);
    const b = bookings.get(acme, id)!;
    expect(b.previous?.data?.vesselVisit?.etd).toBe(b.latest?.data?.vesselVisit?.etd); // no "changed" shown
  });

  it("thins out readings stored before, without changing what anyone sees", async () => {
    const { db, bookings, acme, id, count } = await setup();
    const row = db.prepare("SELECT fetched_at, source, data FROM snapshots WHERE booking_id = ?").get(id) as { fetched_at: string; source: string; data: string };
    const before = bookings.get(acme, id)!;
    for (let i = 0; i < 20; i++) {
      db.prepare("INSERT INTO snapshots (booking_id, fetched_at, source, data, error) VALUES (?, ?, ?, ?, NULL)").run(id, row.fetched_at, row.source, row.data.replace(/"fetchedAt":"[^"]*"/, `"fetchedAt":"2026-12-0${i % 9}T00:00:00.000Z"`));
    }
    expect(count()).toBe(21);
    expect(bookings.compactSnapshots()).toBe(19);
    expect(count()).toBe(2);
    expect(bookings.compactSnapshots()).toBe(0);
    expect(bookings.get(acme, id)?.latest?.data?.containers?.length).toBe(before.latest?.data?.containers?.length);
  });
});

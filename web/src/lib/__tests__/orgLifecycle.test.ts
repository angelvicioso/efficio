import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, safetyCopy } from "../db";
import { AccountService } from "../auth/accounts";
import { BookingService } from "../bookings";
import { MockPortHoustonAdapter } from "../ports/mock";
import { RatesService } from "../ratesService";

const PASSWORD = "correct-horse-battery";

async function setup() {
  const db = openDb(":memory:");
  const a = new AccountService(db);
  const root = await a.setupFirstSuperAdmin({ email: "eduardo@efficio.test", name: "Eduardo", password: PASSWORD });
  const acme = a.createOrganization({ name: "Acme Exports", type: "exporter", domains: ["acme.com"] });
  const globex = a.createOrganization({ name: "Globex Shipping", type: "exporter", domains: ["globex.com"] });
  const join = async (email: string, orgId: number) => {
    const { token } = a.createInvite({ email, orgId, orgRole: "admin", createdBy: root.id });
    return a.acceptInvite(token, { name: email, password: PASSWORD });
  };
  const ann = await join("ann@acme.com", acme.id);
  await join("gia@globex.com", globex.id);
  const s = new BookingService(db, new MockPortHoustonAdapter());
  return { db, a, s, root, acme, globex, ann };
}

describe("deactivating an organization (D-041)", () => {
  it("signs its people out, blocks sign-in, resets and invites, and stops its emails", async () => {
    const { a, root, acme, ann } = await setup();
    const { token: session } = a.createSession(ann.id);
    const { token: invite } = a.createInvite({ email: "bob@acme.com", orgId: acme.id, orgRole: "member", createdBy: root.id });
    a.setOrganizationActive(acme.id, false);
    expect(a.getOrganization(acme.id)?.deactivatedAt).toBeTruthy();
    expect(a.getSessionUser(session)).toBeNull();
    expect(await a.authenticate("ann@acme.com", PASSWORD)).toEqual({ ok: false, reason: "deactivated" });
    expect(a.requestPasswordReset("ann@acme.com")).toBeNull();
    expect(a.findInvite(invite)).toBeNull();
    expect(a.alertRecipients(acme.id)).toEqual([]);
    // Wrong password still reads as an ordinary failure: nothing revealed.
    expect(await a.authenticate("ann@acme.com", "wrong-password-x")).toEqual({ ok: false, reason: "invalid" });

    a.setOrganizationActive(acme.id, true);
    expect((await a.authenticate("ann@acme.com", PASSWORD)).ok).toBe(true);
    expect(a.findInvite(invite)).not.toBeNull();
    expect(a.alertRecipients(acme.id)).toHaveLength(1);
  });

  it("stops checking bookings only it follows; shared ones keep being checked", async () => {
    const { s, a, acme, globex } = await setup();
    await s.add(acme, { carrierCode: "MAEU", bookingNumber: "HOU1002" });
    await s.add(acme, { carrierCode: "HLCU", bookingNumber: "HOU1003" });
    await s.add(globex, { carrierCode: "HLCU", bookingNumber: "HOU1003" });
    a.setOrganizationActive(acme.id, false);
    const due = await s.refreshDue();
    expect(due.refreshed + due.skipped).toBe(1); // only HOU1003, which Globex follows too
  });

  it("refuses an organization that holds a super admin", async () => {
    const { a, db, acme } = await setup();
    db.prepare("UPDATE users SET is_super_admin = 1 WHERE email = 'ann@acme.com'").run();
    expect(() => a.setOrganizationActive(acme.id, false)).toThrow(/super admin/);
    expect(() => a.deleteOrganization(acme.id, "Acme Exports")).toThrow(/super admin/);
  });
});

describe("deleting an organization (D-041)", () => {
  it("needs the exact name, then removes its people, rates and bookings only it followed", async () => {
    const { db, a, s, acme, globex } = await setup();
    await s.add(acme, { carrierCode: "MAEU", bookingNumber: "HOU1002" });
    await s.add(acme, { carrierCode: "HLCU", bookingNumber: "HOU1003" });
    await s.add(globex, { carrierCode: "HLCU", bookingNumber: "HOU1003" });
    new RatesService(db).set(acme.id, "chassisPerDay", 35, null);

    expect(() => a.deleteOrganization(acme.id, "Acme")).toThrow(/exactly/);
    a.deleteOrganization(acme.id, "  acme exports ");
    expect(s.deleteAllUnfollowed()).toBe(1); // HOU1002

    expect(a.getOrganization(acme.id)).toBeNull();
    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    expect(count("SELECT COUNT(*) AS n FROM users WHERE email = 'ann@acme.com'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM org_rates")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM organization_domains WHERE domain = 'acme.com'")).toBe(0);
    expect(s.list(globex).map((b) => b.bookingNumber)).toEqual(["HOU1003"]);
    expect(count("SELECT COUNT(*) AS n FROM bookings")).toBe(1);
  });

  it("saves a copy of the database first", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "efficio-copy-"));
    const db = openDb(path.join(dir, "efficio.db"));
    new AccountService(db).createOrganization({ name: "Acme Exports", type: "exporter" });
    const copy = safetyCopy(db, "delete-acme-exports");
    expect(copy).toMatch(/efficio\.db\.before-delete-acme-exports-/);
    expect((openDb(copy!).prepare("SELECT COUNT(*) AS n FROM organizations").get() as { n: number }).n).toBe(1);
    expect(safetyCopy(openDb(":memory:"), "x")).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

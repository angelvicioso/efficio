import { describe, expect, it } from "vitest";
import { openDb } from "../db";
import { AccountError, AccountService } from "../auth/accounts";
import { canAccessOrg, canManageTeam, canManageOrgSettings } from "../auth/permissions";
import { hashPassword, verifyPassword } from "../auth/crypto";

const PASSWORD = "correct-horse-battery";

async function setup(now = () => new Date("2026-12-01T12:00:00Z")) {
  const a = new AccountService(openDb(":memory:"), now);
  const root = await a.setupFirstSuperAdmin({ email: "Eduardo@Efficio.test", name: "Eduardo", password: PASSWORD });
  const acme = a.createOrganization({ name: "Acme Exports", type: "exporter", domains: ["acme.com"] });
  return { a, root, acme };
}

async function join(a: AccountService, token: string, name = "Person") {
  return a.acceptInvite(token, { name, password: PASSWORD });
}

describe("passwords", () => {
  it("hashes with a salt and verifies", async () => {
    const h1 = await hashPassword("secret-password");
    const h2 = await hashPassword("secret-password");
    expect(h1).not.toBe(h2);
    expect(await verifyPassword("secret-password", h1)).toBe(true);
    expect(await verifyPassword("wrong-password", h1)).toBe(false);
  });
});

describe("first-run setup", () => {
  it("creates one super admin, then refuses", async () => {
    const { a, root } = await setup();
    expect(root.isSuperAdmin).toBe(true);
    expect(root.email).toBe("eduardo@efficio.test");
    await expect(a.setupFirstSuperAdmin({ email: "x@y.com", name: "X", password: PASSWORD })).rejects.toThrow(/already/);
  });

  it("enforces a minimum password length", async () => {
    const a = new AccountService(openDb(":memory:"));
    await expect(a.setupFirstSuperAdmin({ email: "a@b.com", name: "A", password: "short" })).rejects.toThrow(AccountError);
  });
});

describe("organizations and domains", () => {
  it("creates unique slugs", async () => {
    const { a } = await setup();
    expect(a.createOrganization({ name: "Acme Exports", type: "exporter" }).slug).toBe("acme-exports-2");
  });

  it("doesn't create the organization if a domain is rejected", async () => {
    const { a } = await setup();
    expect(() => a.createOrganization({ name: "Bad Co", type: "exporter", domains: ["gmail.com"] })).toThrow(/public email/);
    expect(a.listOrganizations().map((o) => o.name)).toEqual(["Acme Exports"]);
  });

  it("rejects public email domains and domains owned by another org", async () => {
    const { a, acme } = await setup();
    expect(() => a.addDomain(acme.id, "gmail.com")).toThrow(/public email/);
    const other = a.createOrganization({ name: "Other", type: "exporter" });
    expect(() => a.addDomain(other.id, "ACME.com")).toThrow(/another organization/);
    a.addDomain(acme.id, "@acme-intl.com");
    expect(a.getOrganization(acme.id)!.domains).toEqual(["acme-intl.com", "acme.com"]);
  });
});

describe("invites", () => {
  it("only invites emails on the org's domains unless overridden", async () => {
    const { a, root, acme } = await setup();
    expect(() => a.createInvite({ email: "bob@gmail.com", orgId: acme.id, createdBy: root.id })).toThrow(/domains/);
    const { token } = a.createInvite({ email: "bob@gmail.com", orgId: acme.id, createdBy: root.id, allowOtherDomain: true });
    expect(a.findInvite(token)?.email).toBe("bob@gmail.com");
  });

  it("creates a user with the invited role, once", async () => {
    const { a, root, acme } = await setup();
    const { token } = a.createInvite({ email: "ann@acme.com", orgId: acme.id, orgRole: "admin", createdBy: root.id });
    const ann = await join(a, token, "Ann");
    expect(ann).toMatchObject({ orgId: acme.id, orgRole: "admin", isSuperAdmin: false });
    await expect(join(a, token)).rejects.toThrow(/invalid or has expired/);
  });

  it("expires after 7 days", async () => {
    let t = new Date("2026-12-01T12:00:00Z");
    const { a, root, acme } = await setup(() => t);
    const { token } = a.createInvite({ email: "ann@acme.com", orgId: acme.id, createdBy: root.id });
    t = new Date("2026-12-08T12:00:01Z");
    expect(a.findInvite(token)).toBeNull();
  });

  it("invites super admins without an org", async () => {
    const { a, root } = await setup();
    const { token } = a.createInvite({ email: "orlando@efficio.test", isSuperAdmin: true, createdBy: root.id });
    const o = await join(a, token, "Orlando");
    expect(o).toMatchObject({ isSuperAdmin: true, orgId: null });
  });

  it("revokes pending invites only within scope", async () => {
    const { a, root, acme } = await setup();
    const { token, invite } = a.createInvite({ email: "ann@acme.com", orgId: acme.id, createdBy: root.id });
    a.revokeInvite(invite.id, null); // super admin scope: doesn't touch org invites
    expect(a.findInvite(token)).not.toBeNull();
    a.revokeInvite(invite.id, acme.id);
    expect(a.findInvite(token)).toBeNull();
  });
});

describe("login and sessions", () => {
  it("authenticates case-insensitively and rejects wrong passwords and unknown emails", async () => {
    const { a, root } = await setup();
    const ok = await a.authenticate("EDUARDO@efficio.test", PASSWORD);
    expect(ok.ok && ok.user.id).toBe(root.id);
    expect(await a.authenticate("eduardo@efficio.test", "wrong-password")).toEqual({ ok: false, reason: "invalid" });
    expect(await a.authenticate("nobody@efficio.test", PASSWORD)).toEqual({ ok: false, reason: "invalid" });
  });

  it("sessions expire, end on logout, and end when a user is disabled", async () => {
    let t = new Date("2026-12-01T12:00:00Z");
    const { a, root, acme } = await setup(() => t);
    const s1 = a.createSession(root.id);
    expect(a.getSessionUser(s1.token)?.id).toBe(root.id);
    a.deleteSession(s1.token);
    expect(a.getSessionUser(s1.token)).toBeNull();

    const { token } = a.createInvite({ email: "ann@acme.com", orgId: acme.id, orgRole: "admin", createdBy: root.id });
    const ann = await join(a, token);
    const { token: bobInvite } = a.createInvite({ email: "bob@acme.com", orgId: acme.id, createdBy: root.id });
    const bob = await join(a, bobInvite);
    const s2 = a.createSession(bob.id);
    a.setDisabled(bob.id, true);
    expect(a.getSessionUser(s2.token)).toBeNull();
    expect((await a.authenticate("bob@acme.com", PASSWORD)).ok).toBe(false);

    const s3 = a.createSession(ann.id);
    t = new Date("2026-12-15T12:00:01Z"); // 14 days later
    expect(a.getSessionUser(s3.token)).toBeNull();
  });
});

describe("safeguards", () => {
  it("keeps at least one active admin per org and one super admin", async () => {
    const { a, root, acme } = await setup();
    const { token } = a.createInvite({ email: "ann@acme.com", orgId: acme.id, orgRole: "admin", createdBy: root.id });
    const ann = await join(a, token);
    expect(() => a.setOrgRole(ann.id, "member")).toThrow(/at least one active admin/);
    expect(() => a.setDisabled(ann.id, true)).toThrow(/at least one active admin/);
    expect(() => a.setDisabled(root.id, true)).toThrow(/last super admin/);
  });
});

describe("permissions", () => {
  it("lets super admins into every org, members only into their own", async () => {
    const { a, root, acme } = await setup();
    const other = a.createOrganization({ name: "Other", type: "exporter" });
    const { token } = a.createInvite({ email: "bob@acme.com", orgId: acme.id, createdBy: root.id });
    const bob = await join(a, token);

    expect(canAccessOrg(root, acme) && canAccessOrg(root, other)).toBe(true);
    expect(canAccessOrg(bob, acme)).toBe(true);
    expect(canAccessOrg(bob, other)).toBe(false);
    expect(canManageTeam(bob, acme)).toBe(false);
    expect(canManageTeam(root, other)).toBe(true);
    expect(canManageOrgSettings(bob)).toBe(false);
  });
});

describe("carrier organizations", () => {
  it("require one known, unused carrier code", async () => {
    const { a } = await setup();
    expect(() => a.createOrganization({ name: "Maersk", type: "ocean_carrier" })).toThrow(/Choose which carrier/);
    expect(() => a.createOrganization({ name: "Nope Lines", type: "ocean_carrier", carrierCode: "NOPE" })).toThrow(/Unknown carrier/);
    expect(a.createOrganization({ name: "Maersk", type: "ocean_carrier", carrierCode: "maeu" }).carrierCode).toBe("MAEU");
    expect(() => a.createOrganization({ name: "Maersk 2", type: "ocean_carrier", carrierCode: "MAEU" })).toThrow(/already carrier/);
    expect(() => a.createOrganization({ name: "Yolo Exports", type: "exporter", carrierCode: "MSCU" })).toThrow(/Only ocean carrier/);
  });
});

describe("login lockout (R-014, D-021)", () => {
  async function lockedSetup() {
    let t = new Date("2026-12-01T12:00:00Z");
    const ctx = await setup(() => t);
    return { ...ctx, advance: (ms: number) => (t = new Date(t.getTime() + ms)) };
  }
  // One after another: run together, the attempts can finish in any order, so r[4] might not be the 5th.
  const tryWrong = async (a: AccountService, email: string, n: number) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(await a.authenticate(email, "wrong-password"));
    return out;
  };

  it("locks after 5 wrong passwords, even for the right password, for one hour", async () => {
    const { a, advance } = await lockedSetup();
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await a.authenticate("eduardo@efficio.test", "wrong-password"));
    expect(results.slice(0, 4).every((r) => !r.ok && r.reason === "invalid")).toBe(true);
    expect(results[4]).toEqual({ ok: false, reason: "locked", lockedUntil: "2026-12-01T13:00:00.000Z" });
    expect(await a.authenticate("eduardo@efficio.test", PASSWORD)).toMatchObject({ ok: false, reason: "locked" });

    advance(59 * 60_000);
    expect((await a.authenticate("eduardo@efficio.test", PASSWORD)).ok).toBe(false);
    advance(2 * 60_000);
    expect((await a.authenticate("eduardo@efficio.test", PASSWORD)).ok).toBe(true);
  });

  it("a successful sign-in resets the count", async () => {
    const { a } = await lockedSetup();
    await tryWrong(a, "eduardo@efficio.test", 4);
    expect((await a.authenticate("eduardo@efficio.test", PASSWORD)).ok).toBe(true);
    await tryWrong(a, "eduardo@efficio.test", 4);
    expect(a.lockedUntil("eduardo@efficio.test")).toBeNull();
  });

  it("an admin can unlock early", async () => {
    const { a } = await lockedSetup();
    await tryWrong(a, "eduardo@efficio.test", 5);
    expect(a.lockedUntil("EDUARDO@efficio.test")).toBe("2026-12-01T13:00:00.000Z");
    a.unlock("eduardo@efficio.test");
    expect((await a.authenticate("eduardo@efficio.test", PASSWORD)).ok).toBe(true);
  });

  it("unknown emails lock the same way, so lockouts don't reveal which accounts exist", async () => {
    const { a } = await lockedSetup();
    const r = await tryWrong(a, "nobody@efficio.test", 5);
    expect(r[4]).toMatchObject({ ok: false, reason: "locked" });
  });

  it("locks per email: other accounts aren't affected", async () => {
    const { a, root, acme } = await lockedSetup();
    const { token } = a.createInvite({ email: "ann@acme.com", orgId: acme.id, orgRole: "admin", createdBy: root.id });
    await join(a, token);
    await tryWrong(a, "eduardo@efficio.test", 5);
    expect((await a.authenticate("ann@acme.com", PASSWORD)).ok).toBe(true);
  });
});

describe("password resets (D-032)", () => {
  it("sets a new password once, ends sessions and clears a lockout", async () => {
    const { a, root, acme } = await setup();
    const { token: inv } = a.createInvite({ email: "ann@acme.com", orgId: acme.id, orgRole: "admin", createdBy: root.id });
    const ann = await join(a, inv);
    const session = a.createSession(ann.id);
    for (let i = 0; i < 5; i++) await a.authenticate("ann@acme.com", "wrong-password");
    expect(a.lockedUntil("ann@acme.com")).not.toBeNull();

    const { token } = a.createPasswordReset(ann.id, root.id);
    expect(a.findPasswordReset(token)?.email).toBe("ann@acme.com");
    await a.resetPassword(token, "a-brand-new-password");

    expect(a.getSessionUser(session.token)).toBeNull();
    expect(a.lockedUntil("ann@acme.com")).toBeNull();
    expect((await a.authenticate("ann@acme.com", PASSWORD)).ok).toBe(false);
    expect((await a.authenticate("ann@acme.com", "a-brand-new-password")).ok).toBe(true);
    await expect(a.resetPassword(token, "another-password-1")).rejects.toThrow(/already used|invalid/);
  });

  it("expires after 24 hours, and a newer link replaces an older one", async () => {
    let t = new Date("2026-12-01T12:00:00Z");
    const { a, root } = await setup(() => t);
    const first = a.createPasswordReset(root.id, root.id);
    const second = a.createPasswordReset(root.id, root.id);
    expect(a.findPasswordReset(first.token)).toBeNull();
    expect(a.findPasswordReset(second.token)).not.toBeNull();
    t = new Date("2026-12-02T12:00:01Z");
    expect(a.findPasswordReset(second.token)).toBeNull();
  });

  it("enforces the minimum password length", async () => {
    const { a, root } = await setup();
    const { token } = a.createPasswordReset(root.id, root.id);
    await expect(a.resetPassword(token, "short")).rejects.toThrow(/at least/);
    expect(a.findPasswordReset(token)).not.toBeNull(); // not used up by a failed attempt
  });
});

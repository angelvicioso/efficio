import { describe, expect, it } from "vitest";
import { openDb } from "../db";
import { AccountService } from "../auth/accounts";
import { ApiTokenService, MAX_TOKENS_PER_USER } from "../auth/apiTokens";
import { BookingService } from "../bookings";
import { MockPortHoustonAdapter } from "../ports/mock";
import { RatesService } from "../ratesService";
import { ExceptionSettingsService } from "../exceptionSettingsService";
import { handleMcpRequest } from "../mcp/server";
import { houstonTime } from "../mcp/efficioTools";
import { EmptiesService } from "../emptiesService";

const PASSWORD = "correct-horse-battery";

async function setup() {
  const db = openDb(":memory:");
  const accounts = new AccountService(db);
  const root = await accounts.setupFirstSuperAdmin({ email: "eduardo@efficio.test", name: "Eduardo", password: PASSWORD });
  const acme = accounts.createOrganization({ name: "Acme Exports", type: "exporter", domains: ["acme.com"] });
  const globex = accounts.createOrganization({ name: "Globex Shipping", type: "exporter", domains: ["globex.com"] });
  const join = async (email: string, orgId: number) => {
    const { token } = accounts.createInvite({ email, orgId, orgRole: "member", createdBy: root.id });
    return accounts.acceptInvite(token, { name: email, password: PASSWORD });
  };
  const ann = await join("ann@acme.com", acme.id);
  const gia = await join("gia@globex.com", globex.id);
  const bookings = new BookingService(db, new MockPortHoustonAdapter());
  await bookings.add(acme, { carrierCode: "MAEU", bookingNumber: "HOU1002" });
  await bookings.add(acme, { carrierCode: "HLCU", bookingNumber: "HOU1003" });
  await bookings.add(globex, { carrierCode: "MSCU", bookingNumber: "HOU1001" });
  const tokens = new ApiTokenService(db);
  const empties = new EmptiesService(db, new MockPortHoustonAdapter());
  await empties.refreshIfStale();
  const maersk = accounts.createOrganization({ name: "Maersk Line", type: "ocean_carrier", domains: ["maersk.com"], carrierCode: "MAEU" });
  const { token: inv } = accounts.createInvite({ email: "max@maersk.com", orgId: maersk.id, orgRole: "member", createdBy: root.id });
  const max = await accounts.acceptInvite(inv, { name: "Max", password: PASSWORD });
  const deps = { accounts, bookings, rates: new RatesService(db), exceptionSettings: new ExceptionSettingsService(db), empties, linkBase: "https://efficio.test" };
  let id = 0;
  /** One JSON-RPC call over HTTP, like an MCP client makes. */
  const call = async (token: string | null, method: string, params: unknown = {}) => {
    const res = await handleMcpRequest(
      new Request("https://efficio.test/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      }),
      deps,
      tokens,
    );
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  };
  const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const { body } = await call(token, "tools/call", { name, arguments: args });
    const r = body.result;
    return { isError: !!r.isError, text: r.content[0].text as string, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  return { db, accounts, tokens, root, acme, globex, ann, gia, max, call, tool };
}

describe("access keys for AI assistants (S-066)", () => {
  it("are shown once, stored hashed, and stop working when revoked", async () => {
    const { db, tokens, accounts, ann } = await setup();
    const { token, info } = tokens.create(ann.id, "Claude");
    expect(token).toMatch(/^efc_[A-Za-z0-9_-]{43}$/);
    expect(info.hint).toBe(token.slice(-4));
    expect(JSON.stringify(db.prepare("SELECT * FROM api_tokens").all())).not.toContain(token);
    expect(tokens.authenticate(token, accounts)?.id).toBe(ann.id);
    expect(tokens.list(ann.id)[0].lastUsedAt).toBeTruthy();
    tokens.revoke(ann.id + 999, info.id); // someone else can't revoke it
    expect(tokens.authenticate(token, accounts)).not.toBeNull();
    tokens.revoke(ann.id, info.id);
    expect(tokens.authenticate(token, accounts)).toBeNull();
    expect(tokens.list(ann.id)).toEqual([]);
  });

  it("stop working when the user is disabled or the company is deactivated", async () => {
    const { tokens, accounts, ann, acme } = await setup();
    const { token } = tokens.create(ann.id, "Claude");
    accounts.setOrganizationActive(acme.id, false);
    expect(tokens.authenticate(token, accounts)).toBeNull();
    accounts.setOrganizationActive(acme.id, true);
    accounts.setDisabled(ann.id, true);
    expect(tokens.authenticate(token, accounts)).toBeNull();
  });

  it("are limited per person, and reject junk", async () => {
    const { tokens, accounts, ann } = await setup();
    for (let i = 0; i < MAX_TOKENS_PER_USER; i++) tokens.create(ann.id, `k${i}`);
    expect(() => tokens.create(ann.id, "one more")).toThrow(/up to/);
    expect(tokens.authenticate("efc_nope", accounts)).toBeNull();
    expect(tokens.authenticate("Bearer x", accounts)).toBeNull();
    expect(tokens.authenticate(undefined, accounts)).toBeNull();
  });
});

describe("MCP server (S-066)", () => {
  it("refuses requests without a valid key", async () => {
    const { call } = await setup();
    expect((await call(null, "tools/list")).status).toBe(401);
    expect((await call("efc_wrong", "tools/list")).status).toBe(401);
  });

  it("initializes and lists read-only tools", async () => {
    const { call, tokens, ann } = await setup();
    const { token } = tokens.create(ann.id, "Claude");
    const init = await call(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("efficio");
    expect(init.body.result.instructions).toMatch(/Houston local time/);
    const list = await call(token, "tools/list");
    const names = list.body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["activity_stats", "empty_availability", "get_booking", "list_bookings", "list_exceptions", "list_organizations", "list_vessels", "lookup_booking", "track_booking", "upcoming_dates"]);
    // Everything is read-only except track_booking, which only adds (D-050).
    const writers = list.body.result.tools.filter((t: { annotations?: { readOnlyHint?: boolean } }) => !t.annotations?.readOnlyHint);
    expect(writers.map((t: { name: string }) => t.name)).toEqual(["track_booking"]);
    expect(writers[0].annotations.destructiveHint).toBe(false);
  });

  it("answers about the user's own bookings only", async () => {
    const { tool, tokens, ann } = await setup();
    const { token } = tokens.create(ann.id, "Claude");
    const orgs = await tool(token, "list_organizations");
    expect(orgs.data.organizations.map((o: { slug: string }) => o.slug)).toEqual(["acme-exports"]);
    const list = await tool(token, "list_bookings");
    expect(list.data.bookings.map((b: { booking_number: string }) => b.booking_number).sort()).toEqual(["HOU1002", "HOU1003"]);
    expect(list.data.bookings[0].efficio_link).toMatch(/^https:\/\/efficio\.test\/o\/acme-exports\/bookings\/\d+$/);
    // Globex's booking: a live, one-off look-up (S-070), with nothing from Globex's tracking.
    const other = await tool(token, "get_booking", { booking_number: "HOU1001" });
    expect(other.data.already_tracked).toBe(false);
    expect(other.data.looked_up_live).toBe(true);
    expect(other.text).not.toMatch(/globex/i);
    const otherOrg = await tool(token, "list_bookings", { organization: "globex-shipping" });
    expect(otherOrg.isError).toBe(true);
    expect(otherOrg.text).not.toMatch(/Globex Shipping/);
  });

  it("gives booking details with containers, exceptions and money", async () => {
    const { tool, tokens, ann } = await setup();
    const { token } = tokens.create(ann.id, "Claude");
    const r = await tool(token, "get_booking", { booking_number: "hou1003" });
    const b = r.data.bookings[0];
    expect(b.vessel).toMatch(/HAMBURG EXPRESS/);
    expect(b.container_list.length).toBeGreaterThan(0);
    expect(b.moved_to_another_booking).toHaveLength(1);
    expect(b.exceptions.length).toBeGreaterThan(0);
    expect(b.carrier_tracking_link).toMatch(/^https:\/\//);
    const ex = await tool(token, "list_exceptions");
    expect(ex.data.bookings_needing_attention).toBeGreaterThan(0);
    expect(ex.data.money_usd).toBeDefined();
    const dates = await tool(token, "upcoming_dates", { days: 30, from: "2020-01-01" });
    expect(dates.data.to).toBe("2020-01-30");
    const act = await tool(token, "activity_stats", { group_by: "carrier" });
    expect(act.data.containers).toBeGreaterThan(0);
    expect(act.data.held_empty_to_delivered.all.average_days).toBeGreaterThan(0);
    expect(act.data.estimated_cost_usd.total).toBeGreaterThanOrEqual(0);
    expect(act.data.groups.length).toBe(2);
    expect((await tool(token, "activity_stats", { from: "2026-12-10", to: "2026-12-01" })).isError).toBe(true);
    const vessels = await tool(token, "list_vessels");
    expect(vessels.data.vessels.length).toBe(2);
  });

  it("lets super admins ask about any company, but they must name it", async () => {
    const { tool, tokens, root } = await setup();
    const { token } = tokens.create(root.id, "Claude");
    expect((await tool(token, "list_organizations")).data.organizations).toHaveLength(3);
    const unnamed = await tool(token, "list_bookings");
    expect(unnamed.isError).toBe(true);
    const named = await tool(token, "list_bookings", { organization: "globex-shipping" });
    expect(named.data.bookings.map((b: { booking_number: string }) => b.booking_number)).toEqual(["HOU1001"]);
  });

  it("shows exporters every carrier's empties, and carriers only their own (S-068)", async () => {
    const { tool, tokens, ann, max } = await setup();
    const exp = await tool(tokens.create(ann.id, "c").token, "empty_availability");
    const carriers = exp.data.terminals[0].carriers.map((c: { carrier: string }) => c.carrier);
    expect(carriers.length).toBe(5);
    expect(exp.data.terminals[0].carriers.find((c: { carrier: string }) => c.carrier.includes("MAEU")).you_have_bookings_with_them).toBe(true);
    const only = await tool(tokens.create(ann.id, "d").token, "empty_availability", { carrier: "msc" });
    expect(only.data.terminals[0].carriers).toHaveLength(1);
    const car = await tool(tokens.create(max.id, "c").token, "empty_availability");
    expect(car.data.terminals.flatMap((t: { carriers: { carrier: string }[] }) => t.carriers.map((c) => c.carrier))).toEqual(["Maersk (MAEU)", "Maersk (MAEU)"]);
  });

  it("writes times in Houston time with the date spelled out", () => {
    expect(houstonTime("2026-12-19T16:00:00Z")).toBe("Sat 2026-12-19 10:00 AM");
    expect(houstonTime(null)).toBeNull();
  });
});

describe("one-off booking look-ups (S-070)", () => {
  it("looks up a booking live without tracking it, and links to track it", async () => {
    const { db, tokens, ann, tool } = await setup();
    const { token } = tokens.create(ann.id, "ChatGPT");
    const bookingsBefore = (db.prepare("SELECT COUNT(*) AS n FROM bookings").get() as { n: number }).n;
    const snapsBefore = (db.prepare("SELECT COUNT(*) AS n FROM snapshots").get() as { n: number }).n;
    // HOU1001 is tracked by Globex, not Acme.
    const r = await tool(token, "lookup_booking", { booking_number: "hou1001" });
    expect(r.isError).toBe(false);
    expect(r.data.already_tracked).toBe(false);
    expect(r.data.booking_number).toBe("HOU1001");
    expect(r.data.container_list.length).toBeGreaterThan(0);
    expect(r.data.track_in_efficio).toBe("https://efficio.test/o/acme-exports?track=HOU1001&carrier=MSCU");
    expect(r.data.efficio_link).toBeUndefined();
    expect(r.data.money_note).toMatch(/estimates using Acme Exports's rates/);
    // Nothing reveals that Globex tracks it.
    expect(r.text).not.toMatch(/globex/i);
    // Nothing stored about the booking; one log line.
    expect((db.prepare("SELECT COUNT(*) AS n FROM bookings").get() as { n: number }).n).toBe(bookingsBefore);
    expect((db.prepare("SELECT COUNT(*) AS n FROM snapshots").get() as { n: number }).n).toBe(snapsBefore);
    expect(db.prepare("SELECT user_id, booking_number, carrier_code, found FROM booking_lookups").all()).toEqual([
      { user_id: ann.id, booking_number: "HOU1001", carrier_code: "MSCU", found: 1 },
    ]);
  });

  it("answers tracked bookings from Efficio, without a port call or a log line", async () => {
    const { db, tokens, ann, tool } = await setup();
    const { token } = tokens.create(ann.id, "ChatGPT");
    const r = await tool(token, "lookup_booking", { booking_number: "HOU1002" });
    expect(r.data.already_tracked).toBe(true);
    expect(r.data.bookings[0].efficio_link).toContain("/o/acme-exports/bookings/");
    expect((db.prepare("SELECT COUNT(*) AS n FROM booking_lookups").get() as { n: number }).n).toBe(0);
  });

  it("allows 20 different bookings an hour per person", async () => {
    const { tokens, ann, gia, tool } = await setup();
    const { token } = tokens.create(ann.id, "ChatGPT");
    for (let i = 0; i < 20; i++) await tool(token, "lookup_booking", { booking_number: `ZZZ${1000 + i}` });
    const blocked = await tool(token, "lookup_booking", { booking_number: "HOU1005" });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toMatch(/20 different bookings looked up in the last hour/);
    // One already looked up this hour can be checked again.
    expect((await tool(token, "lookup_booking", { booking_number: "ZZZ1003" })).text).not.toMatch(/limit/);
    // Someone else isn't affected.
    const other = tokens.create(gia.id, "ChatGPT").token;
    expect((await tool(other, "lookup_booking", { booking_number: "HOU1005" })).isError).toBe(false);
  });

  it("reuses a recent look-up of the same booking: no port call, not counted", async () => {
    const { db, tokens, ann, tool } = await setup();
    const { token } = tokens.create(ann.id, "ChatGPT");
    const first = await tool(token, "lookup_booking", { booking_number: "HOU1005" });
    const again = await tool(token, "lookup_booking", { booking_number: "HOU1005" });
    expect(first.data.note).not.toMatch(/Reused/);
    expect(again.data.note).toMatch(/Reused from a look-up in the last 10 minutes/);
    expect(again.data.container_list).toEqual(first.data.container_list);
    expect((db.prepare("SELECT COUNT(*) AS n FROM booking_lookups").get() as { n: number }).n).toBe(1);
  });

  it("gives container counts that add up, and $0 money with a reason rather than nothing", async () => {
    const { tokens, ann, tool } = await setup();
    const r = await tool(tokens.create(ann.id, "ChatGPT").token, "lookup_booking", { booking_number: "HOU1001" });
    const k = r.data.containers;
    expect(k.loaded_on_vessel + k.at_terminal_not_loaded + k.out_not_returned + k.never_picked_up).toBe(k.booked);
    expect(r.data.money_usd).toBeDefined();
    if (!r.data.money_usd.already_owed && !r.data.money_usd.at_risk) expect(r.data.money_note).toMatch(/^\$0: /);
  });

  it("estimates money with the company's own rates; carriers get none", async () => {
    const { tokens, ann, max, tool } = await setup();
    // HOU1004 missed its cutoff: exposure at Acme's (default) rates.
    const r = await tool(tokens.create(ann.id, "ChatGPT").token, "lookup_booking", { booking_number: "HOU1004" });
    expect(r.data.already_tracked).toBe(false);
    expect(r.data.money_breakdown_usd.length).toBeGreaterThan(0);
    expect(r.data.money_usd.at_risk + r.data.money_usd.already_owed).toBeGreaterThan(0);
    const c = await tool(tokens.create(max.id, "ChatGPT").token, "lookup_booking", { booking_number: "HOU1006" });
    expect(c.data.money_usd).toBeUndefined();
    expect(c.data.money_note).toBeUndefined();
  });

  it("keeps carriers to their own line, and explains unknown bookings", async () => {
    const { tokens, max, ann, tool } = await setup();
    const { token } = tokens.create(max.id, "ChatGPT");
    expect((await tool(token, "lookup_booking", { booking_number: "HOU1001", carrier: "MSCU" })).text).toMatch(/only look up their own/);
    const own = await tool(token, "lookup_booking", { booking_number: "HOU1006" });
    expect(own.data.carrier).toBe("Maersk (MAEU)");
    expect(own.data.track_in_efficio).toContain("/o/maersk-line?track=HOU1006&carrier=MAEU");
    const annKey = tokens.create(ann.id, "ChatGPT").token;
    const unknown = await tool(annKey, "lookup_booking", { booking_number: "NOPE9999" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/carrier/i);
  });
});

describe("tracking bookings from an AI assistant (S-071)", () => {
  it("tracks bookings for the user's company, like the Track button", async () => {
    const { db, tokens, ann, acme, tool } = await setup();
    const { token } = tokens.create(ann.id, "ChatGPT");
    const r = await tool(token, "track_booking", { booking_numbers: ["hou1004", "HOU1002", "NOPE9999"] });
    expect(r.isError).toBe(false);
    const by = Object.fromEntries(r.data.results.map((x: { booking_number: string }) => [x.booking_number, x]));
    expect(by.HOU1004.outcome).toBe("now tracked");
    expect(by.HOU1004.booking.carrier).toBe("CMA CGM (CMDU)");
    expect(by.HOU1002.outcome).toBe("already tracked");
    expect(by.NOPE9999.outcome).toBe("needs the carrier");
    const party = db
      .prepare("SELECT p.added_by FROM booking_parties p JOIN bookings b ON b.id = p.booking_id WHERE b.booking_number = 'HOU1004' AND p.org_id = ?")
      .get(acme.id) as { added_by: number };
    expect(party.added_by).toBe(ann.id);
    expect((await tool(token, "list_bookings")).data.bookings.map((b: { booking_number: string }) => b.booking_number)).toContain("HOU1004");
  });

  it("keeps carriers to their own line", async () => {
    const { tokens, max, tool } = await setup();
    const { token } = tokens.create(max.id, "ChatGPT");
    const r = await tool(token, "track_booking", { booking_numbers: ["HOU1006"], carrier: "MSCU" });
    expect(r.data.results[0].outcome).toBe("now tracked");
    expect(r.data.results[0].booking.carrier).toBe("Maersk (MAEU)");
  });

  it("refuses on connections approved as read-only", async () => {
    const { db, tokens, ann, tool } = await setup();
    const { token } = tokens.create(ann.id, "Old key", "efficio.read");
    const r = await tool(token, "track_booking", { booking_numbers: ["HOU1004"] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/read-only/);
    expect(db.prepare("SELECT 1 FROM bookings WHERE booking_number = 'HOU1004'").get()).toBeUndefined();
  });
});

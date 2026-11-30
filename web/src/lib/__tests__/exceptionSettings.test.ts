import { describe, expect, it } from "vitest";
import { openDb } from "../db";
import { AccountService } from "../auth/accounts";
import { ExceptionSettingsService } from "../exceptionSettingsService";
import { RatesService } from "../ratesService";
import { DEFAULT_EXCEPTION_SETTINGS } from "../domain/exceptions";

function setup() {
  const db = openDb(":memory:");
  const a = new AccountService(db);
  const acme = a.createOrganization({ name: "Acme Exports", type: "exporter" });
  const globex = a.createOrganization({ name: "Globex Shipping", type: "exporter" });
  return { db, s: new ExceptionSettingsService(db), acme, globex };
}

describe("exception preferences storage (S-063)", () => {
  it("starts from the defaults, with detention free days from the company's rates", () => {
    const { db, s, acme } = setup();
    expect(s.forOrg(acme.id)).toEqual(DEFAULT_EXCEPTION_SETTINGS);
    new RatesService(db).set(acme.id, "detentionFreeDays", 5, null);
    expect(s.forOrg(acme.id).detentionFreeDays).toBe(5);
  });

  it("saves each company's own values separately; blank or default goes back to the default", () => {
    const { s, acme, globex } = setup();
    s.save(acme.id, { pickupHours: 48, deliverHours: 24, vgmHours: null }, ["NO_UPDATE"], null);
    expect(s.overrides(acme.id)).toEqual({ numbers: { pickupHours: 48 }, off: ["NO_UPDATE"] });
    expect(s.forOrg(acme.id)).toMatchObject({ pickupHours: 48, deliverHours: 24, off: ["NO_UPDATE"] });
    expect(s.forOrg(globex.id)).toEqual(DEFAULT_EXCEPTION_SETTINGS);
    s.save(acme.id, { pickupHours: null }, [], null);
    expect(s.overrides(acme.id)).toEqual({ numbers: {}, off: [] });
  });

  it("rejects impossible hours and changes nothing", () => {
    const { s, acme } = setup();
    expect(() => s.save(acme.id, { pickupHours: 48, deliverHours: -1 }, ["ROLLED"], null)).toThrow();
    expect(s.overrides(acme.id)).toEqual({ numbers: {}, off: [] });
  });
});

import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { openDb } from "../db";
import { AccountService } from "../auth/accounts";
import { ApiTokenService } from "../auth/apiTokens";
import { OAuthError, OAuthService, authorizationServerMetadata, fetchableClientIdUrl, protectedResourceMetadata, validRedirectUri } from "../auth/oauth";
import { BookingService } from "../bookings";
import { MockPortHoustonAdapter } from "../ports/mock";
import { RatesService } from "../ratesService";
import { ExceptionSettingsService } from "../exceptionSettingsService";
import { handleMcpRequest } from "../mcp/server";

const PASSWORD = "correct-horse-battery";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const RESOURCE = "https://efficio.test/api/mcp";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function setup(fetchFn?: typeof fetch) {
  const db = openDb(":memory:");
  const accounts = new AccountService(db);
  const root = await accounts.setupFirstSuperAdmin({ email: "eduardo@efficio.test", name: "Eduardo", password: PASSWORD });
  const acme = accounts.createOrganization({ name: "Acme Exports", type: "exporter", domains: ["acme.com"] });
  const { token } = accounts.createInvite({ email: "ann@acme.com", orgId: acme.id, orgRole: "member", createdBy: root.id });
  const ann = await accounts.acceptInvite(token, { name: "Ann", password: PASSWORD });
  let clock = new Date("2026-12-30T15:00:00Z");
  const oauth = new OAuthService(db, () => clock, fetchFn);
  const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
  /** Register like ChatGPT, approve as Ann, exchange the code. */
  const connect = async () => {
    const client = oauth.register({ client_name: "ChatGPT", redirect_uris: [CHATGPT_REDIRECT] });
    const { verifier, challenge } = pkce();
    const checked = await oauth.checkAuthorize(
      { client_id: String(client.client_id), redirect_uri: CHATGPT_REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "efficio.read efficio.track", resource: RESOURCE },
      RESOURCE,
    );
    if (!("req" in checked)) throw new Error("expected ok");
    const code = oauth.issueCode(ann.id, checked.req);
    const tokens = await oauth.token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: String(client.client_id), redirect_uri: CHATGPT_REDIRECT });
    return { client, code, verifier, tokens: tokens as { access_token: string; refresh_token: string; expires_in: number } };
  };
  return { db, accounts, acme, ann, oauth, advance, connect };
}

describe("OAuth sign-in for AI apps (S-069)", () => {
  it("runs the full flow: register, approve, exchange with PKCE, use", async () => {
    const { db, accounts, ann, oauth, connect } = await setup();
    const { client, tokens } = await connect();
    expect(client.client_id).toMatch(/^efcl_/);
    expect(tokens.access_token).toMatch(/^efa_/);
    expect(tokens.refresh_token).toMatch(/^efr_/);
    expect(tokens.expires_in).toBe(3600);
    expect(oauth.authenticate(tokens.access_token, accounts)?.id).toBe(ann.id);
    // Only hashes are stored.
    const dump = JSON.stringify(db.prepare("SELECT * FROM oauth_grants").all()) + JSON.stringify(db.prepare("SELECT * FROM oauth_codes").all());
    expect(dump).not.toContain(tokens.access_token);
    expect(dump).not.toContain(tokens.refresh_token);
    expect(oauth.connectedApps(ann.id).map((a) => a.clientName)).toEqual(["ChatGPT"]);
    expect(oauth.authorize(tokens.access_token, accounts)?.scope).toBe("efficio.read efficio.track");
  });

  it("rejects a wrong PKCE verifier, a reused code and an expired code", async () => {
    const { ann, oauth, advance } = await setup();
    const client = oauth.register({ client_name: "ChatGPT", redirect_uris: [CHATGPT_REDIRECT] });
    const { verifier, challenge } = pkce();
    const req = { clientId: String(client.client_id), redirectUri: CHATGPT_REDIRECT, codeChallenge: challenge, state: null, scope: "efficio.read", resource: null };
    const bad = oauth.issueCode(ann.id, req);
    await expect(oauth.token({ grant_type: "authorization_code", code: bad, code_verifier: pkce().verifier })).rejects.toThrow(/PKCE/);
    // A failed attempt still burns the code.
    await expect(oauth.token({ grant_type: "authorization_code", code: bad, code_verifier: verifier })).rejects.toThrow(/invalid, used or expired/);
    const good = oauth.issueCode(ann.id, req);
    await oauth.token({ grant_type: "authorization_code", code: good, code_verifier: verifier });
    await expect(oauth.token({ grant_type: "authorization_code", code: good, code_verifier: verifier })).rejects.toThrow(OAuthError);
    const late = oauth.issueCode(ann.id, req);
    advance(11 * 60_000);
    await expect(oauth.token({ grant_type: "authorization_code", code: late, code_verifier: verifier })).rejects.toThrow(/expired/);
  });

  it("never redirects to an unregistered address, and requires S256 PKCE", async () => {
    const { oauth } = await setup();
    const client = oauth.register({ client_name: "ChatGPT", redirect_uris: [CHATGPT_REDIRECT] });
    const base = { client_id: String(client.client_id), response_type: "code", code_challenge: pkce().challenge, code_challenge_method: "S256" };
    await expect(oauth.checkAuthorize({ ...base, redirect_uri: "https://evil.example/cb" }, RESOURCE)).rejects.toThrow(/return address/);
    await expect(oauth.checkAuthorize({ ...base, client_id: "efcl_nope" }, RESOURCE)).rejects.toThrow(/isn't registered/);
    const plain = await oauth.checkAuthorize({ ...base, redirect_uri: CHATGPT_REDIRECT, code_challenge_method: "plain" }, RESOURCE);
    expect("redirectError" in plain && plain.redirectError.error).toBe("invalid_request");
    const readOnly = await oauth.checkAuthorize({ ...base, redirect_uri: CHATGPT_REDIRECT, scope: "efficio.read" }, RESOURCE);
    expect("req" in readOnly && readOnly.req.scope).toBe("efficio.read");
    const trackOnly = await oauth.checkAuthorize({ ...base, redirect_uri: CHATGPT_REDIRECT, scope: "efficio.track" }, RESOURCE);
    expect("req" in trackOnly && trackOnly.req.scope).toBe("efficio.read efficio.track");
    const scope = await oauth.checkAuthorize({ ...base, redirect_uri: CHATGPT_REDIRECT, scope: "admin" }, RESOURCE);
    expect("redirectError" in scope && scope.redirectError.error).toBe("invalid_scope");
    const other = await oauth.checkAuthorize({ ...base, redirect_uri: CHATGPT_REDIRECT, resource: "https://other.example/mcp" }, RESOURCE);
    expect("redirectError" in other && other.redirectError.error).toBe("invalid_target");
    // A single registered address is used when the app leaves redirect_uri out.
    const implicit = await oauth.checkAuthorize(base, RESOURCE);
    expect("req" in implicit && implicit.req.redirectUri).toBe(CHATGPT_REDIRECT);
    expect(() => oauth.register({ redirect_uris: ["http://evil.example/cb"] })).toThrow(OAuthError);
    expect(() => oauth.register({ redirect_uris: [] })).toThrow(OAuthError);
  });

  it("refresh tokens rotate, access tokens expire, and disconnecting ends both", async () => {
    const { accounts, ann, oauth, advance, connect } = await setup();
    const { tokens } = await connect();
    advance(61 * 60_000);
    expect(oauth.authenticate(tokens.access_token, accounts)).toBeNull();
    const next = (await oauth.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })) as { access_token: string; refresh_token: string; scope: string };
    expect(next.scope).toBe("efficio.read efficio.track");
    expect(oauth.authenticate(next.access_token, accounts)?.id).toBe(ann.id);
    await expect(oauth.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).rejects.toThrow(/refresh token/);
    oauth.revokeApp(ann.id + 999, oauth.connectedApps(ann.id)[0].id); // not someone else's
    expect(oauth.authenticate(next.access_token, accounts)).not.toBeNull();
    oauth.revokeApp(ann.id, oauth.connectedApps(ann.id)[0].id);
    expect(oauth.authenticate(next.access_token, accounts)).toBeNull();
    await expect(oauth.token({ grant_type: "refresh_token", refresh_token: next.refresh_token })).rejects.toThrow(OAuthError);
    expect(oauth.connectedApps(ann.id)).toEqual([]);
  });

  it("stops working when the company is deactivated", async () => {
    const { accounts, acme, oauth, connect } = await setup();
    const { tokens } = await connect();
    accounts.setOrganizationActive(acme.id, false);
    expect(oauth.authenticate(tokens.access_token, accounts)).toBeNull();
  });

  it("accepts client ID metadata documents from public https URLs only", async () => {
    const id = "https://openai.com/chatgpt.json";
    let fetched = 0;
    const fetchFn = (async (url: string) => {
      fetched++;
      return new Response(JSON.stringify({ client_id: url, client_name: "ChatGPT", redirect_uris: [CHATGPT_REDIRECT] }));
    }) as unknown as typeof fetch;
    const { oauth } = await setup(fetchFn);
    expect((await oauth.client(id))?.clientName).toBe("ChatGPT");
    await oauth.client(id);
    expect(fetched).toBe(1); // cached
    expect(fetchableClientIdUrl("https://127.0.0.1/x")).toBe(false);
    expect(fetchableClientIdUrl("https://localhost/x")).toBe(false);
    expect(fetchableClientIdUrl("https://metadata.internal/x")).toBe(false);
    expect(fetchableClientIdUrl("http://openai.com/x")).toBe(false);
    expect(fetchableClientIdUrl("https://openai.com:8443/x")).toBe(false);
    expect(validRedirectUri("http://localhost:6274/cb")).toBe(true);
    expect(validRedirectUri("https://chatgpt.com/cb#x")).toBe(false);
    // A document that names a different client is refused.
    const liar = new OAuthService(openDb(":memory:"), undefined, (async () => new Response(JSON.stringify({ client_id: "https://other.com/x", redirect_uris: [CHATGPT_REDIRECT] }))) as unknown as typeof fetch);
    expect(await liar.client(id)).toBeNull();
  });

  it("publishes discovery metadata, and the MCP endpoint takes OAuth tokens and points to it", async () => {
    const { db, accounts, oauth, connect } = await setup();
    expect(authorizationServerMetadata("https://efficio.test")).toMatchObject({ issuer: "https://efficio.test", code_challenge_methods_supported: ["S256"], registration_endpoint: "https://efficio.test/api/oauth/register" });
    expect(protectedResourceMetadata("https://efficio.test")).toMatchObject({ resource: RESOURCE, authorization_servers: ["https://efficio.test"] });
    const deps = { accounts, bookings: new BookingService(db, new MockPortHoustonAdapter()), rates: new RatesService(db), exceptionSettings: new ExceptionSettingsService(db), linkBase: "https://efficio.test" };
    const send = (token: string | null) =>
      handleMcpRequest(
        new Request(RESOURCE, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        deps,
        new ApiTokenService(db),
        oauth,
        "https://efficio.test",
      );
    const anon = await send(null);
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toContain('resource_metadata="https://efficio.test/.well-known/oauth-protected-resource/api/mcp"');
    const { tokens } = await connect();
    const ok = await send(tokens.access_token);
    expect(ok.status).toBe(200);
    expect((await ok.json()).result.tools.length).toBeGreaterThan(5);
  });
});

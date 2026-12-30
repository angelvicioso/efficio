import type { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { hashToken } from "./crypto";
import type { AccountService, User } from "./accounts";
import { ALL_SCOPES, DEFAULT_SCOPE, SCOPE_READ, type AiAuth } from "./scopes";

/**
 * OAuth 2.1 sign-in for AI apps (S-069, D-048), following the MCP authorization spec, so people
 * can add Efficio from ChatGPT or Claude.ai with "Connect" → sign in → Allow, instead of copying
 * a key. Efficio is both the authorization server and the MCP resource.
 *
 *  - Clients identify themselves with a Client ID Metadata Document (client_id is an https URL
 *    we fetch) or register with Dynamic Client Registration (RFC 7591). All are public clients:
 *    PKCE (S256) is required, there are no client secrets.
 *  - Redirect URIs must match a registered one exactly.
 *  - Access tokens last 1 hour; refresh tokens 30 days and rotate on every use. Only hashes are
 *    stored. Grants are read-only (scope efficio.read), act as the user, and die with the user
 *    or company, like access keys (D-045).
 */
/** Read-only scope; see scopes.ts for tracking (D-050). */
export const OAUTH_SCOPE = SCOPE_READ;
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
const CODE_TTL_MS = 10 * 60_000;
const CIMD_CACHE_MS = 24 * 60 * 60_000;
const MAX_REDIRECTS = 10;

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  kind: "dcr" | "cimd";
}

export interface ConnectedApp {
  id: number;
  clientName: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  scope: string | null;
  resource: string | null;
}

/** A redirect URI we accept: https, or http on this machine (for local tools). No fragments. */
export function validRedirectUri(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

/** A client ID metadata URL we're willing to fetch: https on a public host name, no IPs or local names. */
export function fetchableClientIdUrl(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
    const h = url.hostname.toLowerCase();
    if (/^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return false;
    if (h === "localhost" || !h.includes(".") || /\.(local|internal|localhost|lan|home|corp)$/.test(h)) return false;
    return url.pathname.length > 1;
  } catch {
    return false;
  }
}

const b64url = (buf: Buffer) => buf.toString("base64url");
const s256 = (verifier: string) => b64url(createHash("sha256").update(verifier).digest());
const sameString = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class OAuthService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private iso(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }

  /** RFC 7591 dynamic client registration. */
  register(meta: Record<string, unknown>): Record<string, unknown> {
    const uris = meta.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECTS || !uris.every((u) => typeof u === "string" && validRedirectUri(u))) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must be 1-10 https URLs (or http on localhost).");
    }
    const grants = Array.isArray(meta.grant_types) ? meta.grant_types : ["authorization_code", "refresh_token"];
    if (!grants.includes("authorization_code")) throw new OAuthError("invalid_client_metadata", "Only the authorization_code grant is supported.");
    const name = (typeof meta.client_name === "string" && meta.client_name.trim().slice(0, 100)) || "AI assistant";
    const clientId = `efcl_${b64url(randomBytes(18))}`;
    const now = this.iso();
    this.db
      .prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris, kind, created_at) VALUES (?, ?, ?, 'dcr', ?)")
      .run(clientId, name, JSON.stringify(uris), now);
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.parse(now) / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: DEFAULT_SCOPE,
    };
  }

  /** The client behind a client_id: registered here, or described by its metadata document URL. */
  async client(clientId: string): Promise<OAuthClient | null> {
    if (!clientId || clientId.length > 500) return null;
    const row = this.db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as
      | { client_id: string; client_name: string; redirect_uris: string; kind: "dcr" | "cimd"; fetched_at: string | null }
      | undefined;
    const fresh = row && (row.kind === "dcr" || (row.fetched_at && this.now().getTime() - Date.parse(row.fetched_at) < CIMD_CACHE_MS));
    if (row && fresh) return { clientId: row.client_id, clientName: row.client_name, redirectUris: JSON.parse(row.redirect_uris), kind: row.kind };
    if (!clientId.startsWith("https://")) return null;
    return this.fetchClientMetadata(clientId);
  }

  private async fetchClientMetadata(clientId: string): Promise<OAuthClient | null> {
    if (!fetchableClientIdUrl(clientId)) return null;
    let doc: Record<string, unknown>;
    try {
      const res = await this.fetchFn(clientId, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const text = await res.text();
      if (text.length > 64 * 1024) return null;
      doc = JSON.parse(text);
    } catch {
      return null;
    }
    // The document must name itself, and list only acceptable redirect URIs.
    if (doc.client_id !== clientId) return null;
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECTS || !uris.every((u) => typeof u === "string" && validRedirectUri(u))) return null;
    const name = (typeof doc.client_name === "string" && doc.client_name.trim().slice(0, 100)) || new URL(clientId).hostname;
    const now = this.iso();
    this.db
      .prepare(
        `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, kind, created_at, fetched_at) VALUES (?, ?, ?, 'cimd', ?, ?)
         ON CONFLICT(client_id) DO UPDATE SET client_name = excluded.client_name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at`,
      )
      .run(clientId, name, JSON.stringify(uris), now, now);
    return { clientId, clientName: name, redirectUris: uris as string[], kind: "cimd" };
  }

  /**
   * Checks an authorization request. Problems with the client or redirect URI throw (they must
   * never redirect anywhere); others come back as an error to send to the redirect URI.
   */
  async checkAuthorize(p: Record<string, string | undefined>, resourceUrl: string): Promise<{ client: OAuthClient; req: AuthorizeRequest } | { client: OAuthClient; redirectError: { uri: string; error: string; description: string; state: string | null } }> {
    const client = await this.client(p.client_id ?? "");
    if (!client) throw new OAuthError("invalid_client", "This app isn't registered with Efficio, or its details couldn't be read.");
    const redirectUri = p.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : "");
    if (!client.redirectUris.includes(redirectUri)) throw new OAuthError("invalid_request", "The app's return address doesn't match what it registered.");
    const state = p.state ?? null;
    const fail = (error: string, description: string) => ({ client, redirectError: { uri: redirectUri, error, description, state } });
    if (p.response_type !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
    if (!p.code_challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge) || p.code_challenge_method !== "S256") {
      return fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
    }
    if (p.resource && p.resource.replace(/\/$/, "") !== resourceUrl) return fail("invalid_target", "Unknown resource.");
    const asked = (p.scope ?? "").split(/\s+/).filter(Boolean);
    if (asked.some((s) => !(ALL_SCOPES as readonly string[]).includes(s))) return fail("invalid_scope", `Scopes are ${ALL_SCOPES.join(" and ")}.`);
    // No scope asked: everything (D-050). Reading always comes with any grant.
    const scope = asked.length ? [...new Set([SCOPE_READ, ...asked])].join(" ") : DEFAULT_SCOPE;
    return { client, req: { clientId: client.clientId, redirectUri, codeChallenge: p.code_challenge, state, scope, resource: p.resource ?? null } };
  }

  /** After the user clicks Allow: a one-time code for the app's redirect. */
  issueCode(userId: number, req: AuthorizeRequest): string {
    const code = `efcode_${b64url(randomBytes(32))}`;
    this.db
      .prepare("INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(hashToken(code), req.clientId, userId, req.redirectUri, req.codeChallenge, req.scope, this.iso(CODE_TTL_MS));
    return code;
  }

  /** The token endpoint. Returns the JSON body to send. */
  async token(p: Record<string, string | undefined>): Promise<Record<string, unknown>> {
    if (p.grant_type === "authorization_code") return this.exchangeCode(p);
    if (p.grant_type === "refresh_token") return this.refresh(p);
    throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  private async exchangeCode(p: Record<string, string | undefined>) {
    const code = p.code ?? "";
    const row = this.db.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").get(hashToken(code)) as
      | { code_hash: string; client_id: string; user_id: number; redirect_uri: string; code_challenge: string; scope: string | null; expires_at: string; used_at: string | null }
      | undefined;
    if (!row || row.used_at || Date.parse(row.expires_at) < this.now().getTime()) throw new OAuthError("invalid_grant", "The code is invalid, used or expired.");
    // Mark used before anything else: a code works once, even if the rest fails.
    this.db.prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?").run(this.iso(), row.code_hash);
    if (p.client_id && p.client_id !== row.client_id) throw new OAuthError("invalid_grant", "The code was issued to another app.");
    if (p.redirect_uri && p.redirect_uri !== row.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri doesn't match.");
    if (!p.code_verifier || !sameString(s256(p.code_verifier), row.code_challenge)) throw new OAuthError("invalid_grant", "PKCE verification failed.");
    const client = await this.client(row.client_id);
    // Old codes are cleaned up as new ones are used.
    this.db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(this.iso(-CODE_TTL_MS));
    return this.newGrant(row.user_id, row.client_id, client?.clientName ?? "AI assistant", row.scope ?? SCOPE_READ);
  }

  private newGrant(userId: number, clientId: string, clientName: string, scope: string) {
    const access = `efa_${b64url(randomBytes(32))}`;
    const refresh = `efr_${b64url(randomBytes(32))}`;
    this.db
      .prepare(
        "INSERT INTO oauth_grants (user_id, client_id, client_name, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(userId, clientId, clientName, hashToken(access), this.iso(ACCESS_TTL_MS), hashToken(refresh), this.iso(REFRESH_TTL_MS), this.iso(), scope);
    return this.tokenBody(access, refresh, scope);
  }

  private tokenBody(access: string, refresh: string, scope: string) {
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope };
  }

  private refresh(p: Record<string, string | undefined>) {
    const token = p.refresh_token ?? "";
    const row = this.db.prepare("SELECT id, client_id, refresh_expires_at, revoked_at, scope FROM oauth_grants WHERE refresh_hash = ?").get(hashToken(token)) as
      | { id: number; client_id: string; refresh_expires_at: string; revoked_at: string | null; scope: string }
      | undefined;
    if (!row || row.revoked_at || Date.parse(row.refresh_expires_at) < this.now().getTime()) throw new OAuthError("invalid_grant", "The refresh token is invalid, revoked or expired.");
    if (p.client_id && p.client_id !== row.client_id) throw new OAuthError("invalid_grant", "The token was issued to another app.");
    const access = `efa_${b64url(randomBytes(32))}`;
    const refresh = `efr_${b64url(randomBytes(32))}`;
    this.db
      .prepare("UPDATE oauth_grants SET access_hash = ?, access_expires_at = ?, refresh_hash = ?, refresh_expires_at = ? WHERE id = ?")
      .run(hashToken(access), this.iso(ACCESS_TTL_MS), hashToken(refresh), this.iso(REFRESH_TTL_MS), row.id);
    return this.tokenBody(access, refresh, row.scope);
  }

  /** The user an access token acts for, or null (unknown, expired, revoked, or user/company off). */
  authenticate(token: string | null | undefined, accounts: AccountService): User | null {
    return this.authorize(token, accounts)?.user ?? null;
  }

  /** The user and permissions of an access token (D-050), or null. */
  authorize(token: string | null | undefined, accounts: AccountService): AiAuth<User> | null {
    if (!token?.startsWith("efa_") || token.length > 200) return null;
    const row = this.db.prepare("SELECT id, user_id, access_expires_at, revoked_at, last_used_at, scope FROM oauth_grants WHERE access_hash = ?").get(hashToken(token)) as
      | { id: number; user_id: number; access_expires_at: string; revoked_at: string | null; last_used_at: string | null; scope: string }
      | undefined;
    const now = this.now();
    if (!row || row.revoked_at || Date.parse(row.access_expires_at) < now.getTime()) return null;
    const user = accounts.getUser(row.user_id);
    if (!user || user.disabled) return null;
    if (user.orgId !== null && accounts.getOrganization(user.orgId)?.deactivatedAt) return null;
    if (!row.last_used_at || now.getTime() - Date.parse(row.last_used_at) > 60_000) {
      this.db.prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?").run(now.toISOString(), row.id);
    }
    return { user, scope: row.scope };
  }

  /** Apps the user has connected and not revoked (refresh still valid). */
  connectedApps(userId: number): ConnectedApp[] {
    return (
      this.db
        .prepare("SELECT id, client_name, created_at, last_used_at FROM oauth_grants WHERE user_id = ? AND revoked_at IS NULL AND refresh_expires_at > ? ORDER BY id")
        .all(userId, this.iso()) as { id: number; client_name: string; created_at: string; last_used_at: string | null }[]
    ).map((r) => ({ id: r.id, clientName: r.client_name, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }

  revokeApp(userId: number, grantId: number): void {
    this.db.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL").run(this.iso(), grantId, userId);
  }
}

/** Standard metadata documents (RFC 8414 and RFC 9728) for a public base URL. */
export function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...ALL_SCOPES],
    client_id_metadata_document_supported: true,
    service_documentation: `${base}/account#ai`,
  };
}

export function protectedResourceMetadata(base: string) {
  return {
    resource: `${base}/api/mcp`,
    authorization_servers: [base],
    scopes_supported: [...ALL_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Efficio",
  };
}

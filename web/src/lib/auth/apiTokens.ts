import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { hashToken } from "./crypto";
import { AccountError, AccountService, type User } from "./accounts";
import { DEFAULT_SCOPE, type AiAuth } from "./scopes";

/**
 * Personal access keys for AI assistants connecting over MCP (S-066, D-045).
 * A key acts as its user, read-only: it sees exactly what the user sees in Efficio, and stops
 * working when the key is revoked, the user is disabled, or their company is deactivated.
 * Only a hash is stored; the key itself is shown once, when it's created.
 */
export interface ApiTokenInfo {
  id: number;
  name: string;
  /** Last 4 characters, so people can tell their keys apart. */
  hint: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export const TOKEN_PREFIX = "efc_";
export const MAX_TOKENS_PER_USER = 10;
const LAST_USED_GRANULARITY_MS = 60_000;

interface Row {
  id: number;
  name: string;
  hint: string;
  created_at: string;
  last_used_at: string | null;
}
const toInfo = (r: Row): ApiTokenInfo => ({ id: r.id, name: r.name, hint: r.hint, createdAt: r.created_at, lastUsedAt: r.last_used_at });

export class ApiTokenService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
  ) {}

  create(userId: number, nameInput: string, scope: string = DEFAULT_SCOPE): { token: string; info: ApiTokenInfo } {
    const name = nameInput.trim().slice(0, 60) || "AI assistant";
    const active = this.list(userId).length;
    if (active >= MAX_TOKENS_PER_USER) throw new AccountError(`You can have up to ${MAX_TOKENS_PER_USER} keys. Revoke one you no longer use first.`);
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const created = this.now().toISOString();
    const r = this.db
      .prepare("INSERT INTO api_tokens (user_id, name, token_hash, hint, created_at, scope) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
      .get(userId, name, hashToken(token), token.slice(-4), created, scope) as { id: number };
    return { token, info: { id: r.id, name, hint: token.slice(-4), createdAt: created, lastUsedAt: null } };
  }

  list(userId: number): ApiTokenInfo[] {
    return (
      this.db
        .prepare("SELECT id, name, hint, created_at, last_used_at FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY id")
        .all(userId) as unknown as Row[]
    ).map(toInfo);
  }

  /** Only the key's owner can revoke it. */
  revoke(userId: number, id: number): void {
    this.db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL").run(this.now().toISOString(), id, userId);
  }

  /** The user a key belongs to, or null if the key is unknown, revoked, or its user can't sign in. */
  authenticate(token: string | null | undefined, accounts: AccountService): User | null {
    return this.authorize(token, accounts)?.user ?? null;
  }

  /** The user a key acts for and what it may do (D-050), or null. */
  authorize(token: string | null | undefined, accounts: AccountService): AiAuth<User> | null {
    if (!token || !token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
    const r = this.db
      .prepare("SELECT id, user_id, last_used_at, scope FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL")
      .get(hashToken(token)) as { id: number; user_id: number; last_used_at: string | null; scope: string } | undefined;
    if (!r) return null;
    const user = accounts.getUser(r.user_id);
    if (!user || user.disabled) return null;
    if (user.orgId !== null && accounts.getOrganization(user.orgId)?.deactivatedAt) return null;
    const now = this.now();
    if (!r.last_used_at || now.getTime() - Date.parse(r.last_used_at) > LAST_USED_GRANULARITY_MS) {
      this.db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(now.toISOString(), r.id);
    }
    return { user, scope: r.scope };
  }
}

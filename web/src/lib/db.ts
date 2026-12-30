import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

/**
 * SQLite via Node's built-in driver: no native build step, one file on disk.
 * Fine for a single-server POC; swap for Postgres when we have real users.
 */
const SCHEMA_VERSION = 15;

/**
 * Shared bookings (P-001, D-015): one record per real booking (carrier + number).
 * Kept as it was at schema v3 because the v3 upgrade uses it; later columns are added
 * by their own upgrade step (and by SCHEMA for new databases).
 * Organizations reach a booking through booking_parties; carrier organizations
 * also see every booking with their carrier code.
 */
const BOOKING_TABLES = `
  CREATE TABLE bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    carrier_code TEXT NOT NULL,
    booking_number TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (carrier_code, booking_number)
  );
  CREATE TABLE booking_parties (
    booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('claimed', 'verified')),
    added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (booking_id, org_id)
  );
  CREATE INDEX booking_parties_org ON booking_parties(org_id);
  CREATE TABLE snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    fetched_at TEXT NOT NULL,
    source TEXT NOT NULL,
    data TEXT,
    error TEXT
  );
  CREATE INDEX snapshots_booking ON snapshots(booking_id, id);
`;

/**
 * Failed sign-in tracking (R-014, D-021). Keyed by email, including emails with no
 * account, so a lockout never reveals whether an account exists.
 */
const LOGIN_ATTEMPTS_TABLE = `
  CREATE TABLE login_attempts (
    email TEXT PRIMARY KEY,
    failures INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    last_failure_at TEXT
  );
`;

/** Admin-issued password reset links (D-032). Only the token's hash is stored. */
const PASSWORD_RESETS_TABLE = `
  CREATE TABLE password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  );
`;

/**
 * Email (D-037): every email Efficio sends or previews, alert de-duplication, daily summaries,
 * and each user's alert preference.
 */
const EMAIL_TABLES = `
  CREATE TABLE email_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    text_body TEXT NOT NULL,
    html_body TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('preview', 'sent', 'failed')),
    error TEXT,
    provider_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX email_outbox_created ON email_outbox(created_at);
  CREATE TABLE alerts_sent (
    org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    alert_key TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (org_id, booking_id, kind, alert_key)
  );
  CREATE TABLE digests_sent (
    org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (org_id, day)
  );
`;

/**
 * Upgrades from older versions. v2 -> v3 keeps organizations, users, sessions and invites,
 * and resets bookings: before v3 they had no carrier and only ever held simulated data.
 */
const MIGRATIONS: Record<number, string> = {
  3: `
    ALTER TABLE organizations ADD COLUMN carrier_code TEXT;
    CREATE UNIQUE INDEX organizations_carrier ON organizations(carrier_code) WHERE carrier_code IS NOT NULL;
    DROP TABLE snapshots;
    DROP TABLE bookings;
    ${BOOKING_TABLES}
  `,
  4: LOGIN_ATTEMPTS_TABLE,
  5: PASSWORD_RESETS_TABLE,
  6: `${EMAIL_TABLES} ALTER TABLE users ADD COLUMN email_alerts INTEGER NOT NULL DEFAULT 1;`,
  // Each company's own rates for money-at-risk estimates (D-040).
  8: `
    CREATE TABLE org_rates (
      org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      rate_key TEXT NOT NULL,
      value REAL NOT NULL,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (org_id, rate_key)
    );
  `,
  // AI connections may track bookings, if approved with that permission (S-071, D-050).
  // Existing keys and connections were approved as read-only, so they stay read-only.
  15: `
    ALTER TABLE api_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'efficio.read';
    ALTER TABLE oauth_grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'efficio.read';
  `,
  // One-off booking look-ups from AI assistants, without tracking (S-070, D-049).
  14: `
    CREATE TABLE booking_lookups (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      org_id INTEGER,
      carrier_code TEXT,
      booking_number TEXT NOT NULL,
      found INTEGER NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX booking_lookups_user ON booking_lookups(user_id, at);
  `,
  // OAuth sign-in for AI apps such as ChatGPT (S-069, D-048).
  13: `
    CREATE TABLE oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      fetched_at TEXT
    );
    CREATE TABLE oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      scope TEXT,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE TABLE oauth_grants (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL,
      client_name TEXT NOT NULL,
      access_hash TEXT NOT NULL UNIQUE,
      access_expires_at TEXT NOT NULL,
      refresh_hash TEXT NOT NULL UNIQUE,
      refresh_expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX oauth_grants_user ON oauth_grants(user_id);
  `,
  // Port-wide readings, e.g. empty containers per carrier (S-068, D-047).
  12: `
    CREATE TABLE port_readings (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      source TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      data TEXT,
      error TEXT
    );
    CREATE INDEX port_readings_kind ON port_readings(kind, id);
  `,
  // Access keys for AI assistants over MCP (S-066, D-045).
  11: `
    CREATE TABLE api_tokens (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      hint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX api_tokens_user ON api_tokens(user_id);
  `,
  // Each company's preferences, e.g. when exceptions start (D-042).
  10: `
    CREATE TABLE org_settings (
      org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value REAL NOT NULL,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (org_id, key)
    );
  `,
  // Pausing a company without deleting it (D-041).
  9: `ALTER TABLE organizations ADD COLUMN deactivated_at TEXT;`,
  // Parties see readings by id, not timestamp (timestamps can tie within a millisecond).
  7: `
    ALTER TABLE booking_parties ADD COLUMN since_snapshot INTEGER NOT NULL DEFAULT 0;
    UPDATE booking_parties SET since_snapshot = (
      SELECT COALESCE(MAX(s.id), 0) FROM snapshots s
      WHERE s.booking_id = booking_parties.booking_id AND s.fetched_at < booking_parties.created_at
    );
  `,
};

const SCHEMA = `
  CREATE TABLE organizations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    carrier_code TEXT,
    created_at TEXT NOT NULL,
    deactivated_at TEXT
  );
  CREATE UNIQUE INDEX organizations_carrier ON organizations(carrier_code) WHERE carrier_code IS NOT NULL;
  CREATE TABLE organization_domains (
    domain TEXT PRIMARY KEY,
    org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE
  );
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    is_super_admin INTEGER NOT NULL DEFAULT 0,
    org_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
    org_role TEXT,
    disabled_at TEXT,
    created_at TEXT NOT NULL,
    email_alerts INTEGER NOT NULL DEFAULT 1,
    CHECK (is_super_admin = 1 OR (org_id IS NOT NULL AND org_role IN ('admin', 'member')))
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE invites (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    org_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
    org_role TEXT,
    is_super_admin INTEGER NOT NULL DEFAULT 0,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  );
${BOOKING_TABLES}${LOGIN_ATTEMPTS_TABLE}${PASSWORD_RESETS_TABLE}${EMAIL_TABLES}
  ALTER TABLE booking_parties ADD COLUMN since_snapshot INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE org_rates (
    org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    rate_key TEXT NOT NULL,
    value REAL NOT NULL,
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (org_id, rate_key)
  );
  CREATE TABLE org_settings (
    org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value REAL NOT NULL,
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (org_id, key)
  );
  CREATE TABLE api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    hint TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    scope TEXT NOT NULL DEFAULT 'efficio.read'
  );
  CREATE INDEX api_tokens_user ON api_tokens(user_id);
  CREATE TABLE port_readings (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    data TEXT,
    error TEXT
  );
  CREATE INDEX port_readings_kind ON port_readings(kind, id);
  CREATE TABLE oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    fetched_at TEXT
  );
  CREATE TABLE oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    scope TEXT,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE TABLE oauth_grants (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    access_hash TEXT NOT NULL UNIQUE,
    access_expires_at TEXT NOT NULL,
    refresh_hash TEXT NOT NULL UNIQUE,
    refresh_expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    scope TEXT NOT NULL DEFAULT 'efficio.read'
  );
  CREATE INDEX oauth_grants_user ON oauth_grants(user_id);
  CREATE TABLE booking_lookups (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    org_id INTEGER,
    carrier_code TEXT,
    booking_number TEXT NOT NULL,
    found INTEGER NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX booking_lookups_user ON booking_lookups(user_id, at);
  CREATE INDEX users_org ON users(org_id);
  CREATE INDEX sessions_user ON sessions(user_id);
`;

let db: DatabaseSync | null = null;

/**
 * Safety copies kept next to the database (D-051). Each is a full copy, and the hosted disk is
 * small (1 GB), so older ones are removed before a new one is made: the newest complete copy
 * stays, plus the new one. Before this, copies piled up until the disk was full.
 */
export const KEEP_SAFETY_COPIES = 1;

/** Copies of `file` made by Efficio, newest first: efficio.db.before-v15-…, efficio.db.before-delete-acme-…. */
export function listSafetyCopies(file: string): { path: string; mtimeMs: number; size: number }[] {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.before-`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(prefix))
    .map((n) => {
      const full = path.join(dir, n);
      const st = fs.statSync(full);
      return { path: full, mtimeMs: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** A copy that opens and is as long as its pages say: copies cut short by a full disk aren't. */
function completeCopy(file: string, size: number): boolean {
  try {
    const c = new DatabaseSync(file, { readOnly: true });
    try {
      const { page_count } = c.prepare("PRAGMA page_count").get() as { page_count: number };
      const { page_size } = c.prepare("PRAGMA page_size").get() as { page_size: number };
      c.prepare("SELECT COUNT(*) FROM sqlite_master").get();
      return page_count > 0 && size >= page_count * page_size;
    } finally {
      c.close();
    }
  } catch {
    return false;
  }
}

/** Deletes all but the newest `keep` complete safety copies (and any incomplete ones). Returns what was removed. */
export function pruneSafetyCopies(file: string, keep = KEEP_SAFETY_COPIES): string[] {
  const removed: string[] = [];
  let kept = 0;
  for (const c of listSafetyCopies(file)) {
    if (kept < keep && completeCopy(c.path, c.size)) {
      kept++;
      continue;
    }
    try {
      fs.rmSync(c.path, { force: true });
      removed.push(path.basename(c.path));
    } catch {
      // leave it; the space check below reports the problem
    }
  }
  if (removed.length) console.log(`[db] removed ${removed.length} older safety cop${removed.length === 1 ? "y" : "ies"}: ${removed.join(", ")}`);
  return removed;
}

/** Bytes a VACUUM INTO copy of the open database needs (it skips free pages). */
function copySize(conn: DatabaseSync): number {
  const n = (q: string) => Object.values(conn.prepare(q).get() as Record<string, number>)[0];
  return (n("PRAGMA page_count") - n("PRAGMA freelist_count")) * n("PRAGMA page_size");
}

/** Makes a safety copy, after pruning old ones and checking there's room, with a clear error if not. */
function writeSafetyCopy(conn: DatabaseSync, file: string, copy: string): void {
  pruneSafetyCopies(file);
  const need = copySize(conn);
  try {
    const st = fs.statfsSync(path.dirname(file));
    const free = st.bavail * st.bsize;
    // Room for the copy plus some headroom for the database's own writes.
    if (free < need + 20 * 1024 * 1024) {
      const mb = (b: number) => `${Math.round(b / 1024 / 1024)} MB`;
      throw new Error(
        `Not enough disk space for a safety copy of the database: it needs about ${mb(need)} and ${mb(free)} is free. Increase the disk size (Render: the service's Disks settings).`,
      );
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Not enough disk space")) throw e;
    // statfs not available: try anyway
  }
  conn.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
}

export function openDb(file: string): DatabaseSync {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const conn = new DatabaseSync(file);
  conn.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

  const { user_version: version } = conn.prepare("PRAGMA user_version").get() as { user_version: number };
  if (version === 0) {
    const hasTables = conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bookings'").get();
    if (hasTables) {
      // Pre-login POC database (no organizations). It only ever held simulated data.
      throw new Error(`Database ${file} is from before logins were added. Delete it and restart.`);
    }
    conn.exec(`BEGIN; ${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
  } else if (version < SCHEMA_VERSION) {
    // Safety copy before changing the database's structure (D-022): if an upgrade goes wrong,
    // the previous file is next to it, e.g. efficio.db.before-v4-2026-11-25T05-00-00Z.
    if (file !== ":memory:") {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");
      writeSafetyCopy(conn, file, `${file}.before-v${SCHEMA_VERSION}-${stamp}`);
    }
    for (let v = version + 1; v <= SCHEMA_VERSION; v++) {
      conn.exec("PRAGMA foreign_keys = OFF;");
      conn.exec(`BEGIN; ${MIGRATIONS[v]} PRAGMA user_version = ${v}; COMMIT;`);
      conn.exec("PRAGMA foreign_keys = ON;");
    }
  } else if (version > SCHEMA_VERSION) {
    throw new Error(`Database ${file} has schema version ${version}, newer than this app (${SCHEMA_VERSION}).`);
  }
  return conn;
}

/**
 * A copy of the whole database next to its file, e.g. efficio.db.before-delete-acme-2026-11-28T15-00-00Z.
 * Returns the copy's path, or null for in-memory databases.
 */
export function safetyCopy(conn: DatabaseSync, label: string): string | null {
  const row = conn.prepare("PRAGMA database_list").all().find((d) => (d as { name: string }).name === "main") as { file: string } | undefined;
  if (!row?.file) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");
  const copy = `${row.file}.before-${label.replace(/[^a-z0-9-]/gi, "-")}-${stamp}`;
  writeSafetyCopy(conn, row.file, copy);
  return copy;
}

export function getDb(): DatabaseSync {
  db ??= openDb(process.env.EFFICIO_DB_PATH ?? path.join(process.cwd(), ".data", "efficio.db"));
  return db;
}

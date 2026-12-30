import Link from "next/link";
import { ORG_TYPES } from "@/lib/auth/accounts";
import { CARRIERS, carrierName } from "@/lib/domain/carriers";
import { requireSuperAdmin } from "@/lib/auth/session";
import { formatHouston, formatTime } from "@/lib/format";
import { accountService, bookingService } from "@/lib/service";
import { ActionForm } from "../ActionForm";
import {
  createOrganizationAction,
  inviteSuperAdminAction,
  revokeSuperAdminInviteAction,
  setSuperAdminDisabledAction,
  unlockSuperAdminAction,
  addSampleDataAction,
  removeSampleDataAction,
  checkPortHoustonAction,
  checkBookingAction,
  resetSuperAdminPasswordAction,
} from "./actions";
import { portHoustonConfigured } from "@/lib/ports/navis/check";
import { hasSampleData } from "@/lib/demo/sample";
import { dataSourceSetting, getPortAdapter } from "@/lib/ports";

export const dynamic = "force-dynamic";

export default async function AdminPage({ searchParams }: { searchParams: Promise<{ sampleRemoved?: string; deleted?: string }> }) {
  const me = await requireSuperAdmin();
  const { sampleRemoved, deleted } = await searchParams;
  const accounts = accountService();
  const orgs = accounts.listOrganizations();
  const superAdmins = accounts.listSuperAdmins();
  const pending = accounts.listPendingInvites(null);
  const lookups = bookingService().recentLookups(50);

  return (
    <>
      {deleted && (
        <p className="callout" role="status">
          {deleted} was deleted. A copy of the database from just before is saved on the server.
        </p>
      )}
      {sampleRemoved !== undefined && (
        <p className="callout" role="status">
          {Number(sampleRemoved) > 0 ? "Sample data removed: the sample companies and their bookings are gone." : "There was no sample data to remove."}
        </p>
      )}
      <section className="intro">
        <h1>All organizations</h1>
        <p className="small">
          <Link href="/admin/emails">Emails sent by Efficio →</Link>
          {" · "}
          <Link href="/account#ai">Connect an AI assistant (MCP access key) →</Link>
        </p>
        <p className="muted">Every customer has its own workspace. Open one to see its bookings and manage its team.</p>
      </section>

      {orgs.length === 0 ? (
        <p className="empty">No organizations yet. Create the first one below.</p>
      ) : (
        <div className="table-wrap section">
          <table>
            <thead>
              <tr>
                <th>Organization</th>
                <th>Type</th>
                <th>Email domains</th>
                <th>Users</th>
                <th>Bookings</th>
                <th>Manage</th>
              </tr>
            </thead>
            <tbody>
              {orgs.map((o) => (
                <tr key={o.id}>
                  <td>
                    <Link href={`/o/${o.slug}`} className="booking-link">
                      {o.name}
                    </Link>
                    {o.deactivatedAt && (
                      <div>
                        <span className="badge badge-not-on-file">Deactivated</span>
                      </div>
                    )}
                  </td>
                  <td>
                    {ORG_TYPES[o.type]}
                    {o.carrierCode && <div className="muted small">{carrierName(o.carrierCode)} ({o.carrierCode})</div>}
                  </td>
                  <td>{o.domains.length ? o.domains.join(", ") : <span className="muted">None</span>}</td>
                  <td>
                    <Link href={`/o/${o.slug}/team`}>{o.userCount}</Link>
                  </td>
                  <td>{o.bookingCount}</td>
                  <td>
                    <Link href={`/o/${o.slug}/team?manage=1#manage`} className="small">
                      {o.deactivatedAt ? "Reactivate or delete" : "Deactivate or delete"}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <section className="card">
        <h2>Create an organization</h2>
        <ActionForm action={createOrganizationAction} submitLabel="Create organization" className="stack">
          <label>
            Company name
            <input name="name" required placeholder="e.g. Gulf Coast Exports" />
          </label>
          <label>
            Type
            <select name="type" defaultValue="exporter">
              {Object.entries(ORG_TYPES).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Carrier <span className="muted small">(ocean carriers only)</span>
            <select name="carrierCode" defaultValue="">
              <option value="">Not a carrier</option>
              {Object.entries(CARRIERS).map(([code, name]) => (
                <option key={code} value={code}>
                  {name} ({code})
                </option>
              ))}
            </select>
          </label>
          <p className="muted small">
            A carrier organization automatically sees every booking under its carrier code and can verify the customers on them.
          </p>
          <label>
            Email domains <span className="muted small">(comma-separated, e.g. gulfcoastexports.com)</span>
            <input name="domains" placeholder="company.com" />
          </label>
          <p className="muted small">
            Only people with these email domains can be invited (super admins can override). Free email providers like
            gmail.com aren’t allowed.
          </p>
        </ActionForm>
      </section>

      {/* Remove must stay available after switching to live data; only Add is limited to simulated mode. */}
      {(getPortAdapter().source === "mock" || hasSampleData(accounts)) && (
        <section className="card">
          <h2>Sample data</h2>
          <p className="muted small">
            Adds three sample companies (Acme Exports, Globex Shipping and Maersk Line as a carrier) with simulated bookings and
            containers, so there’s something to explore. It creates <strong>no logins</strong>: open the companies from the list
            above, or invite real people into them. Remove it any time; real companies are never touched.
          </p>
          {hasSampleData(accounts) && getPortAdapter().source !== "mock" && (
            <p className="callout small">
              Efficio is on live Port Houston data, so these sample bookings now show as “not at terminal”. Remove them to keep
              the live data clean.
            </p>
          )}
          {hasSampleData(accounts) ? (
            <ActionForm action={removeSampleDataAction} submitLabel="Remove sample data" variant="danger" />
          ) : (
            <ActionForm action={addSampleDataAction} submitLabel="Add sample data" variant="secondary" />
          )}
        </section>
      )}

      <section className="card">
        <h2>Port Houston connection</h2>
        {(() => {
          const ds = dataSourceSetting();
          return (
            <p className={`callout small ${ds.kind === "live" ? "" : "callout-preview"}`}>
              <strong>Data source: {ds.kind === "live" ? "live Port Houston data" : "simulated data"}.</strong>{" "}
              The server sees <code>PORT_ADAPTER</code> = <code>{ds.raw === null ? "(not set)" : JSON.stringify(ds.raw)}</code>.{" "}
              {ds.kind === "simulated" &&
                (ds.recognized
                  ? "To use live data, set it to navis in Render → Environment, then choose “Save, rebuild, and deploy”."
                  : "That value isn’t recognized, so Efficio uses simulated data. Set it to navis.")}
            </p>
          );
        })()}
        {portHoustonConfigured() ? (
          <>
            <p className="muted small">
              Signs in to Port Houston and calls each data source once. The report shows field names and formats only (for
              example dates as 9999-99-99), never real values, so it’s safe to share. The app keeps showing{" "}
              {getPortAdapter().source === "mock" ? "simulated" : "live"} data either way.
            </p>
            <ActionForm action={checkPortHoustonAction} submitLabel="Test Port Houston connection" pendingLabel="Testing… (up to a minute)" variant="secondary" />
            <h3>Test a booking</h3>
            <p className="muted small">
              Looks up one real booking the way Efficio will once live data is on, and shows each step and the result.
              Unlike the connection test, this shows real values, for this one booking only.
            </p>
            <ActionForm action={checkBookingAction} submitLabel="Test booking" pendingLabel="Looking up… (up to a minute)" variant="secondary" className="stack">
              <label>
                Carrier
                <select name="carrierCode" required defaultValue="">
                  <option value="" disabled>
                    Carrier…
                  </option>
                  {Object.entries(CARRIERS).map(([code, name]) => (
                    <option key={code} value={code}>
                      {name} ({code})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Booking number
                <input name="bookingNumber" required autoComplete="off" />
              </label>
            </ActionForm>
          </>
        ) : (
          <p className="muted small">
            Not configured. Add the <code>PORT_HOUSTON_EVP_*</code> settings in the hosting dashboard (see docs/deploy/render.md) to test the
            connection here.
          </p>
        )}
      </section>

      <section className="card">
        <h2>Super admins</h2>
        <div className="table-wrap flat">
          <table>
            <tbody>
              {superAdmins.map((u) => (
                <tr key={u.id}>
                  <td>
                    {u.name}
                    {u.id === me.id && <span className="muted small"> (you)</span>}
                    <div className="muted small">{u.email}</div>
                  </td>
                  <td>
                    {u.disabled ? <span className="badge badge-closed">Disabled</span> : <span className="badge badge-open">Active</span>}
                    {(() => {
                      const until = accounts.lockedUntil(u.email);
                      return until ? (
                        <div className="lock-line">
                          <span className="badge badge-closing-soon">Locked until {formatTime(until)}</span>
                          <form action={unlockSuperAdminAction} className="inline">
                            <input type="hidden" name="userId" value={u.id} />
                            <button type="submit" className="link-button">
                              Unlock
                            </button>
                          </form>
                        </div>
                      ) : null;
                    })()}
                  </td>
                  <td className="actions-cell">
                    {u.id !== me.id && (
                      <div className="row-actions">
                        <ActionForm action={resetSuperAdminPasswordAction} submitLabel="Reset password" variant="secondary" className="inline reset-form">
                          <input type="hidden" name="userId" value={u.id} />
                        </ActionForm>
                        <ActionForm action={setSuperAdminDisabledAction} submitLabel={u.disabled ? "Enable" : "Disable"} variant="secondary" className="inline">
                          <input type="hidden" name="userId" value={u.id} />
                          <input type="hidden" name="disabled" value={u.disabled ? "0" : "1"} />
                        </ActionForm>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {pending.length > 0 && (
          <>
            <h3>Pending super admin invites</h3>
            <ul className="plain-list">
              {pending.map((i) => (
                <li key={i.id}>
                  {i.email} <span className="muted small">· expires {formatHouston(i.expiresAt)}</span>
                  <form action={revokeSuperAdminInviteAction} className="inline">
                    <input type="hidden" name="inviteId" value={i.id} />
                    <button type="submit" className="link-button">
                      Revoke
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          </>
        )}

        <h3>Invite a super admin</h3>
        <ActionForm action={inviteSuperAdminAction} submitLabel="Create invite link" className="stack">
          <label>
            Email
            <input name="email" type="email" required />
          </label>
          <p className="muted small">Super admins can see and change every organization’s data. Only invite Efficio team members.</p>
        </ActionForm>
      </section>
      <section className="section" id="lookups">
        <h2>Booking look-ups from AI assistants</h2>
        <p className="muted small">
          One-off look-ups through ChatGPT, Claude and other assistants (S-070): who asked about which booking. Nothing else
          is stored about these bookings. Each person can make 20 an hour.
        </p>
        {lookups.length === 0 ? (
          <p className="empty">None yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Who</th>
                  <th>Company</th>
                  <th>Booking</th>
                  <th>At the port?</th>
                </tr>
              </thead>
              <tbody>
                {lookups.map((l, i) => (
                  <tr key={i}>
                    <td>{formatHouston(l.at)}</td>
                    <td>{accounts.getUser(l.userId)?.email ?? "(removed)"}</td>
                    <td>{l.orgId !== null ? (accounts.getOrganization(l.orgId)?.name ?? "(removed)") : "—"}</td>
                    <td>
                      {l.bookingNumber} <span className="muted small">{l.carrierCode ?? ""}</span>
                    </td>
                    <td>{l.found ? "Yes" : "No"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

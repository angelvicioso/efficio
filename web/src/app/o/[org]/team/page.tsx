import { canManageOrgSettings } from "@/lib/auth/permissions";
import type { Organization } from "@/lib/auth/accounts";
import { deleteOrganizationAction, setOrganizationActiveAction } from "../../../admin/actions";
import { requireTeamManager } from "@/lib/auth/session";
import { formatHouston, formatTime } from "@/lib/format";
import { accountService } from "@/lib/service";
import { ActionForm } from "../../../ActionForm";
import {
  addDomainAction,
  inviteMemberAction,
  removeDomainAction,
  revokeInviteAction,
  setDisabledAction,
  setRoleAction,
  unlockMemberAction,
  resetMemberPasswordAction,
} from "../actions";

export const dynamic = "force-dynamic";

export default async function TeamPage({ params, searchParams }: { params: Promise<{ org: string }>; searchParams: Promise<{ manage?: string }> }) {
  const { manage } = await searchParams;
  const { org: slug } = await params;
  const { user, org } = await requireTeamManager(slug);
  const accounts = accountService();
  const members = accounts.listUsers(org.id);
  const pending = accounts.listPendingInvites(org.id);
  const isSuper = canManageOrgSettings(user);

  return (
    <>
      <section className="intro">
        <h1>Team</h1>
        <p className="muted">People at {org.name} who can see and manage its bookings.</p>
      </section>

      <section className="card">
        <h2>Members ({members.length})</h2>
        {members.length === 0 ? (
          <p className="muted">No one has joined yet. Invite the first admin below.</p>
        ) : (
          <div className="table-wrap flat">
            <table>
              <thead>
                <tr>
                  <th>Person</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.id}>
                    <td>
                      {m.name}
                      {m.id === user.id && <span className="muted small"> (you)</span>}
                      <div className="muted small">{m.email}</div>
                    </td>
                    <td>
                      <ActionForm action={setRoleAction} submitLabel="Save" variant="secondary" className="inline">
                        <input type="hidden" name="org" value={org.slug} />
                        <input type="hidden" name="userId" value={m.id} />
                        <select name="role" defaultValue={m.orgRole ?? "member"} aria-label={`Role for ${m.name}`}>
                          <option value="member">Member</option>
                          <option value="admin">Admin</option>
                        </select>
                      </ActionForm>
                    </td>
                    <td>
                      {m.disabled ? <span className="badge badge-closed">Disabled</span> : <span className="badge badge-open">Active</span>}
                      {(() => {
                        const until = accounts.lockedUntil(m.email);
                        return until ? (
                          <div className="lock-line">
                            <span className="badge badge-closing-soon">Locked until {formatTime(until)}</span>
                            <form action={unlockMemberAction} className="inline">
                              <input type="hidden" name="org" value={org.slug} />
                              <input type="hidden" name="userId" value={m.id} />
                              <button type="submit" className="link-button">
                                Unlock
                              </button>
                            </form>
                          </div>
                        ) : null;
                      })()}
                    </td>
                    <td className="actions-cell">
                      {m.id !== user.id && (
                        <div className="row-actions">
                          <ActionForm action={resetMemberPasswordAction} submitLabel="Reset password" variant="secondary" className="inline reset-form">
                            <input type="hidden" name="org" value={org.slug} />
                            <input type="hidden" name="userId" value={m.id} />
                          </ActionForm>
                          <ActionForm action={setDisabledAction} submitLabel={m.disabled ? "Enable" : "Disable"} variant="secondary" className="inline">
                            <input type="hidden" name="org" value={org.slug} />
                            <input type="hidden" name="userId" value={m.id} />
                            <input type="hidden" name="disabled" value={m.disabled ? "0" : "1"} />
                          </ActionForm>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted small">Admins can invite people and manage this team. Members can track bookings.</p>
      </section>

      <section className="card">
        <h2>Invite someone</h2>
        {pending.length > 0 && (
          <>
            <h3>Pending invites</h3>
            <ul className="plain-list">
              {pending.map((i) => (
                <li key={i.id}>
                  {i.email} <span className="muted small">· {i.orgRole} · expires {formatHouston(i.expiresAt)}</span>
                  <form action={revokeInviteAction} className="inline">
                    <input type="hidden" name="org" value={org.slug} />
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
        <ActionForm action={inviteMemberAction} submitLabel="Create invite link" className="stack">
          <input type="hidden" name="org" value={org.slug} />
          <label>
            Email
            <input name="email" type="email" required placeholder={org.domains[0] ? `name@${org.domains[0]}` : "name@company.com"} />
          </label>
          <label>
            Role
            <select name="role" defaultValue={members.length === 0 ? "admin" : "member"}>
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
          </label>
          {isSuper && org.domains.length > 0 && (
            <label className="checkbox">
              <input type="checkbox" name="allowOtherDomain" /> Allow an email outside {org.domains.join(", ")}
            </label>
          )}
          <p className="muted small">Efficio doesn’t send email yet. Copy the link and send it to them yourself.</p>
        </ActionForm>
      </section>

      <section className="card">
        <h2>Email domains</h2>
        {org.domains.length === 0 ? (
          <p className="muted">No domains set. Anyone can be invited.</p>
        ) : (
          <ul className="plain-list">
            {org.domains.map((d) => (
              <li key={d}>
                {d}
                {isSuper && (
                  <form action={removeDomainAction} className="inline">
                    <input type="hidden" name="org" value={org.slug} />
                    <input type="hidden" name="domain" value={d} />
                    <button type="submit" className="link-button">
                      Remove
                    </button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
        {isSuper ? (
          <ActionForm action={addDomainAction} submitLabel="Add domain" variant="secondary" className="inline-form">
            <input type="hidden" name="org" value={org.slug} />
            <input name="domain" placeholder="company.com" aria-label="Domain" required />
          </ActionForm>
        ) : (
          <p className="muted small">Contact Efficio to change your company’s domains.</p>
        )}
      </section>

      {isSuper && <OrganizationLifecycle org={org} open={manage === "1"} />}
    </>
  );
}

/** Super admins only (D-041): pause a company, or delete it for good. */
function OrganizationLifecycle({ org, open }: { org: Organization; open: boolean }) {
  return (
    <details className="card danger-zone" id="manage" open={open}>
      <summary>{org.deactivatedAt ? "Reactivate or delete this organization" : "Deactivate or delete this organization"}</summary>
      {org.deactivatedAt ? (
        <>
          <h3>Reactivate</h3>
          <p className="small">
            Deactivated {formatHouston(org.deactivatedAt)}. Reactivating lets its people sign in again and restarts checks on its bookings.
          </p>
          <ActionForm action={setOrganizationActiveAction} submitLabel="Reactivate" variant="secondary">
            <input type="hidden" name="org" value={org.slug} />
            <input type="hidden" name="active" value="yes" />
          </ActionForm>
        </>
      ) : (
        <>
          <h3>Deactivate</h3>
          <p className="small">
            Signs everyone at {org.name} out and stops them signing in. Efficio stops checking bookings only they follow, and stops
            emailing them. Nothing is deleted: you can reactivate any time.
          </p>
          <ActionForm action={setOrganizationActiveAction} submitLabel="Deactivate" variant="secondary">
            <input type="hidden" name="org" value={org.slug} />
            <input type="hidden" name="active" value="no" />
          </ActionForm>
        </>
      )}
      <h3>Delete for good</h3>
      <p className="small">
        Deletes {org.name}, its people, invites, rates and email history, and its link to every booking. Bookings nobody else
        follows are deleted too; other companies keep theirs. There’s no undo in the app: Efficio saves a copy of the database
        on the server first.
      </p>
      <ActionForm action={deleteOrganizationAction} submitLabel="Delete organization" variant="danger" className="stack">
        <input type="hidden" name="org" value={org.slug} />
        <label>
          Type <strong>{org.name}</strong> to confirm
          <input name="confirmName" autoComplete="off" required />
        </label>
      </ActionForm>
    </details>
  );
}

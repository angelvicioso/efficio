import { baseUrl, requireUser } from "@/lib/auth/session";
import { apiTokenService, mailService } from "@/lib/service";
import { formatHouston } from "@/lib/format";
import { ActionForm } from "../ActionForm";
import { createApiTokenAction, revokeApiTokenAction, setMyEmailAlertsAction } from "../auth-actions";

export const dynamic = "force-dynamic";

export default async function AccountPage() {
  const user = await requireUser();
  const preview = mailService().mode !== "postmark";
  const keys = apiTokenService().list(user.id);
  const mcpUrl = `${await baseUrl()}/api/mcp`;
  return (
    <>
      <section className="intro">
        <h1>Your account</h1>
        <p className="muted">
          {user.name} · {user.email}
        </p>
      </section>
      <section className="card">
        <h2>Email alerts</h2>
        {user.isSuperAdmin ? (
          <p className="muted">Super admins don’t get booking alerts: alerts go to the people at each company.</p>
        ) : (
          <>
            <p>
              Alerts are <strong>{user.emailAlerts ? "on" : "off"}</strong>. When on, you get an email when:
            </p>
            <ul>
              <li>a booking needs attention close to its cargo cutoff (empties not picked up, containers not delivered), or missed its cutoff. Your company chooses when, under Preferences → Exceptions;</li>
              <li>the terminal changes a booking’s receiving date or cutoffs;</li>
              <li>and a summary each morning (7 AM Houston time) when anything needs attention.</li>
            </ul>
            <form action={setMyEmailAlertsAction}>
              <input type="hidden" name="on" value={user.emailAlerts ? "0" : "1"} />
              <button type="submit" className={user.emailAlerts ? "secondary" : undefined}>
                {user.emailAlerts ? "Turn alerts off" : "Turn alerts on"}
              </button>
            </form>
          </>
        )}
        {preview && <p className="muted small">Note: Efficio isn’t sending email yet (preview mode), so nothing will arrive for now.</p>}
      </section>
      <section className="card" id="ai">
        <h2>AI assistants</h2>
        <p>
          Connect Claude, ChatGPT, Cursor or another AI assistant to Efficio and ask about your bookings in plain words, like
          “what needs attention this week?” or “where are the containers on HOU1003?”. It sees exactly what you see here, and
          can’t change anything.
        </p>
        <p className="small">
          Server address: <code>{mcpUrl}</code> (MCP, Streamable HTTP)
        </p>
        <ActionForm action={createApiTokenAction} submitLabel="Create access key" pendingLabel="Creating…" className="stack">
          <label>
            Name it after the app you’ll use it in
            <input name="name" maxLength={60} placeholder="e.g. Claude on my laptop" />
          </label>
        </ActionForm>
        {keys.length > 0 && (
          <div className="table-wrap flat">
            <table>
              <thead>
                <tr>
                  <th>Key</th>
                  <th>Created</th>
                  <th>Last used</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.id}>
                    <td>
                      {k.name} <span className="muted mono small">…{k.hint}</span>
                    </td>
                    <td>{formatHouston(k.createdAt)}</td>
                    <td>{k.lastUsedAt ? formatHouston(k.lastUsedAt) : "Never"}</td>
                    <td>
                      <form action={revokeApiTokenAction}>
                        <input type="hidden" name="id" value={k.id} />
                        <button type="submit" className="secondary small-button">
                          Revoke
                        </button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted small">
          Treat a key like a password: anyone with it can read your company’s bookings. Revoke it if it’s lost or you stop
          using the app. Keys stop working if your account or company is turned off.
        </p>
      </section>
    </>
  );
}

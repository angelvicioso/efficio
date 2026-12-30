import { redirect } from "next/navigation";
import { OAuthError } from "@/lib/auth/oauth";
import { accountService, oauthService } from "@/lib/service";
import { baseUrl, getCurrentUser } from "@/lib/auth/session";
import { approveOAuthAction, denyOAuthAction } from "./actions";
import { SCOPE_TRACK, hasScope } from "@/lib/auth/scopes";

export const dynamic = "force-dynamic";

type Params = Record<string, string | undefined>;

function errorRedirect(uri: string, error: string, description: string, state: string | null, issuer: string): string {
  const u = new URL(uri);
  u.searchParams.set("error", error);
  u.searchParams.set("error_description", description);
  if (state) u.searchParams.set("state", state);
  u.searchParams.set("iss", issuer);
  return u.toString();
}

/** "Allow ChatGPT to read your Efficio bookings?" (S-069, D-048). */
export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = await searchParams;
  const p: Params = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
  const base = await baseUrl();
  let checked;
  try {
    checked = await oauthService().checkAuthorize(p, `${base}/api/mcp`);
  } catch (e) {
    if (!(e instanceof OAuthError)) throw e;
    return (
      <section className="auth-card">
        <h1>Can’t connect this app</h1>
        <p>{e.message}</p>
        <p className="muted small">Try connecting again from the app. If it keeps happening, tell the Efficio team which app you used.</p>
      </section>
    );
  }
  if ("redirectError" in checked) {
    const r = checked.redirectError;
    redirect(errorRedirect(r.uri, r.error, r.description, r.state, base));
  }
  const query = new URLSearchParams(Object.entries(p).filter((e): e is [string, string] => typeof e[1] === "string")).toString();
  const user = await getCurrentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/oauth/authorize?${query}`)}`);
  const org = user.orgId !== null ? accountService().getOrganization(user.orgId) : null;
  const appName = checked.client.clientName;
  const appHost = (() => {
    try {
      return new URL(checked.req.redirectUri).host;
    } catch {
      return "";
    }
  })();
  return (
    <section className="auth-card">
      <h1>Connect {appName} to Efficio?</h1>
      <p>
        <strong>{appName}</strong> wants to read Efficio as <strong>{user.name}</strong>
        {org ? ` (${org.name})` : user.isSuperAdmin ? " (super admin: every company)" : ""}.
      </p>
      <ul>
        <li>It can see your bookings, containers, vessels, dates{org?.type === "ocean_carrier" ? "" : ", money at risk"} and empties: the same as you see here.</li>
        {hasScope(checked.req.scope, SCOPE_TRACK) ? (
          <li>
            When you ask it to, it can <strong>start tracking bookings</strong> for {org ? org.name : "a company"}, like the Track button.
            It can’t remove or change anything.
          </li>
        ) : (
          <li>It can’t change or delete anything.</li>
        )}
        <li>What it reads is sent to {appName}’s company, under your agreement with them.</li>
        <li>You can disconnect it any time under Your account → AI assistants.</li>
      </ul>
      {user.isSuperAdmin && (
        <p className="callout callout-preview small">You’re a super admin: this app will be able to read every company’s bookings. Disconnect it when you’re done.</p>
      )}
      <div className="consent-actions">
        <form action={approveOAuthAction}>
          <input type="hidden" name="query" value={query} />
          <button type="submit">Allow</button>
        </form>
        <form action={denyOAuthAction}>
          <input type="hidden" name="query" value={query} />
          <button type="submit" className="secondary">
            Cancel
          </button>
        </form>
      </div>
      <p className="small">
        After you choose, you go back to <strong>{appHost || appName}</strong>. If that isn’t the app you’re connecting, click Cancel.
      </p>
    </section>
  );
}

import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser, homePath } from "@/lib/auth/session";
import { accountService } from "@/lib/service";
import { ActionForm } from "../ActionForm";
import { loginAction } from "../auth-actions";

export const dynamic = "force-dynamic";

/** Only our own OAuth approval page may be a return address after sign-in (no open redirects). */
function safeNext(next: string | string[] | undefined): string | null {
  const n = Array.isArray(next) ? next[0] : next;
  return n && n.startsWith("/oauth/authorize?") ? n : null;
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const next = safeNext((await searchParams).next);
  if (!accountService().hasAnyUser()) redirect("/setup");
  const user = await getCurrentUser();
  if (user) redirect(next ?? homePath(user));
  return (
    <section className="auth-card">
      <h1>Sign in to Efficio</h1>
      {next && <p className="muted">Sign in to connect your AI app.</p>}
      <ActionForm action={loginAction} submitLabel="Sign in" pendingLabel="Signing in…" className="stack">
        {next && <input type="hidden" name="next" value={next} />}
        <label>
          Email
          <input name="email" type="email" autoComplete="email" required />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
      </ActionForm>
      <p className="muted small">
        <Link href="/forgot">Forgot your password?</Link> · Efficio is invite-only: ask your company’s Efficio admin for an
        invite.
      </p>
    </section>
  );
}

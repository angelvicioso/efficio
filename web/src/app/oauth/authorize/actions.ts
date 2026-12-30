"use server";

import { redirect } from "next/navigation";
import { baseUrl, requireUser } from "@/lib/auth/session";
import { oauthService } from "@/lib/service";

async function recheck(formData: FormData) {
  // Everything is checked again: a server action can be called directly, not only from the page.
  const p = Object.fromEntries(new URLSearchParams(String(formData.get("query") ?? "")));
  const base = await baseUrl();
  const checked = await oauthService().checkAuthorize(p, `${base}/api/mcp`);
  if ("redirectError" in checked) throw new Error("Invalid sign-in request.");
  return { ...checked, base };
}

function back(uri: string, params: Record<string, string | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.toString();
}

export async function approveOAuthAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const { req, base } = await recheck(formData);
  const code = oauthService().issueCode(user.id, req);
  redirect(back(req.redirectUri, { code, state: req.state, iss: base }));
}

export async function denyOAuthAction(formData: FormData): Promise<void> {
  await requireUser();
  const { req, base } = await recheck(formData);
  redirect(back(req.redirectUri, { error: "access_denied", error_description: "The user cancelled.", state: req.state, iss: base }));
}

import { OAuthError } from "@/lib/auth/oauth";
import { OPEN_CORS } from "@/lib/requestBase";
import { oauthService } from "@/lib/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { ...OPEN_CORS, "cache-control": "no-store", pragma: "no-cache" };

/** Token endpoint: exchanges a sign-in code (with PKCE) or a refresh token for tokens (D-048). */
export async function POST(req: Request) {
  let params: Record<string, string>;
  try {
    const type = req.headers.get("content-type") ?? "";
    const text = await req.text();
    if (text.length > 16 * 1024) throw new Error("too big");
    params = type.includes("application/json")
      ? Object.fromEntries(Object.entries(JSON.parse(text)).map(([k, v]) => [k, String(v)]))
      : Object.fromEntries(new URLSearchParams(text));
  } catch {
    return Response.json({ error: "invalid_request", error_description: "Unreadable request." }, { status: 400, headers: NO_STORE });
  }
  // Public clients only, but accept client_id sent through HTTP Basic too.
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (basic && !params.client_id) {
    try {
      params.client_id = decodeURIComponent(Buffer.from(basic, "base64").toString().split(":")[0]);
    } catch {
      // ignore
    }
  }
  try {
    return Response.json(await oauthService().token(params), { headers: NO_STORE });
  } catch (e) {
    if (e instanceof OAuthError) return Response.json({ error: e.code, error_description: e.message }, { status: e.status, headers: NO_STORE });
    throw e;
  }
}
export function OPTIONS() {
  return new Response(null, { status: 204, headers: OPEN_CORS });
}

import { OAuthError } from "@/lib/auth/oauth";
import { OPEN_CORS } from "@/lib/requestBase";
import { oauthService } from "@/lib/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Dynamic client registration (RFC 7591), used by ChatGPT and other MCP clients (D-048). */
export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    const text = await req.text();
    if (text.length > 16 * 1024) throw new Error("too big");
    body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
  } catch {
    return Response.json({ error: "invalid_client_metadata", error_description: "Send the client metadata as a JSON object." }, { status: 400, headers: OPEN_CORS });
  }
  try {
    return Response.json(oauthService().register(body), { status: 201, headers: OPEN_CORS });
  } catch (e) {
    if (e instanceof OAuthError) return Response.json({ error: e.code, error_description: e.message }, { status: e.status, headers: OPEN_CORS });
    throw e;
  }
}
export function OPTIONS() {
  return new Response(null, { status: 204, headers: OPEN_CORS });
}

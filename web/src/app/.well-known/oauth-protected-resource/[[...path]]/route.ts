import { protectedResourceMetadata } from "@/lib/auth/oauth";
import { OPEN_CORS, requestBase } from "@/lib/requestBase";

export const dynamic = "force-dynamic";

/** Protected resource metadata (RFC 9728) for /api/mcp: names Efficio as its own sign-in server. */
export function GET(req: Request) {
  return Response.json(protectedResourceMetadata(requestBase(req)), { headers: OPEN_CORS });
}
export function OPTIONS() {
  return new Response(null, { status: 204, headers: OPEN_CORS });
}

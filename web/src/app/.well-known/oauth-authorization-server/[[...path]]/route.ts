import { authorizationServerMetadata } from "@/lib/auth/oauth";
import { OPEN_CORS, requestBase } from "@/lib/requestBase";

export const dynamic = "force-dynamic";

/** OAuth server metadata (RFC 8414): how AI apps find Efficio's sign-in (D-048). */
export function GET(req: Request) {
  return Response.json(authorizationServerMetadata(requestBase(req)), { headers: OPEN_CORS });
}
export function OPTIONS() {
  return new Response(null, { status: 204, headers: OPEN_CORS });
}

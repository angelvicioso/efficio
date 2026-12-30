// Some MCP clients look for OpenID-style discovery: serve the same OAuth metadata (D-048).
export { GET, OPTIONS } from "../oauth-authorization-server/[[...path]]/route";
export const dynamic = "force-dynamic";

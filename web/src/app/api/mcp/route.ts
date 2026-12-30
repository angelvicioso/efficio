import { handleMcpRequest } from "@/lib/mcp/server";
import { accountService, apiTokenService, bookingService, emptiesService, exceptionSettingsService, linkBase, oauthService, ratesService } from "@/lib/service";
import { requestBase } from "@/lib/requestBase";

/** MCP endpoint for AI assistants (S-066). Auth is the Bearer access key, not the session cookie. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handle = (req: Request) =>
  handleMcpRequest(
    req,
    { accounts: accountService(), bookings: bookingService(), rates: ratesService(), exceptionSettings: exceptionSettingsService(), empties: emptiesService(), linkBase: linkBase() },
    apiTokenService(),
    oauthService(),
    requestBase(req),
  );

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
export const OPTIONS = handle;

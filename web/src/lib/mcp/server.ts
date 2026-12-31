import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { User } from "@/lib/auth/accounts";
import type { ApiTokenService } from "@/lib/auth/apiTokens";
import type { OAuthService } from "@/lib/auth/oauth";
import { OPEN_CORS } from "@/lib/requestBase";
import { DEFAULT_SCOPE, SCOPE_TRACK, hasScope } from "@/lib/auth/scopes";
import { EfficioTools, ToolInputError, type McpDeps } from "./efficioTools";

/**
 * Efficio's MCP server (S-066, D-045): lets a user's AI assistant (Claude, ChatGPT, Cursor...)
 * answer questions about their bookings. Stateless Streamable HTTP at /api/mcp, read-only,
 * authenticated with a personal access key (Authorization: Bearer efc_...).
 */
const INSTRUCTIONS = `Efficio tracks ocean export bookings at Port Houston with live terminal data.
All times are Houston local time (America/Chicago). "Already owed" money is charges adding up now;
"at risk" is what could be charged if the booking's critical problems aren't fixed. Data is the
latest the port reported (see port_data_checked). Efficio is read-only from here except track_booking: to refresh
or remove bookings, use the efficio_link. Don't invent booking numbers. When the user gives booking numbers (typed, or from a
file or photo), call get_booking for each: it looks up untracked ones live from the port. Never answer
that a booking can't be checked just because the company doesn't track it.
For averages, trends and costs over time (days holding containers, detention spend, by carrier or
month), use activity_stats and mention its notes when they matter (estimates, tracked bookings only).
For a booking the company doesn't track, use lookup_booking (one-off, live, not saved). Afterwards,
offer to track it: track_booking does that when the user says yes (only then). If tracking isn't
allowed on this connection, give the track_in_efficio link instead. Never claim a booking is
tracked unless track_booking said so.
Container counts add up: booked = loaded + at terminal not loaded + out not returned + never picked up;
boxes in moved_to_another_booking are counted separately. Use these fields rather than inferring
"unaccounted" containers. money_usd of 0 means nothing is owed at the company's rates (see money_note),
not that money is unavailable. Look-ups are limited to 20 different bookings per hour (re-checks of the same booking are free); check each booking once per question.`;

const org = z.string().max(80).optional().describe("Organization slug. Leave out unless you are a super admin (see list_organizations).");
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function buildMcpServer(deps: McpDeps, user: User, scope: string = "efficio.read"): McpServer {
  const tools = new EfficioTools(deps, user);
  const server = new McpServer({ name: "efficio", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  // One log line per tool call (who, which tool, how it went), to see what AI apps actually do.
  // No booking contents; error messages are Efficio's own.
  const register = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, cb: unknown) =>
    register(name, config, async (...args: unknown[]) => {
      const started = Date.now();
      const input = (args[0] ?? {}) as Record<string, unknown>;
      const numbers = [input.booking_number, ...(Array.isArray(input.booking_numbers) ? input.booking_numbers : [])].filter(Boolean).length;
      try {
        const res = (await (cb as (...a: unknown[]) => Promise<{ isError?: boolean; content?: { text?: string }[] }>)(...args)) ?? {};
        const outcome = res.isError ? `error: ${String(res.content?.[0]?.text ?? "").slice(0, 160)}` : "ok";
        console.log(`[mcp] user ${user.id} ${String(name)}${numbers ? ` (${numbers} booking${numbers === 1 ? "" : "s"})` : ""} ${outcome} in ${Date.now() - started} ms`);
        return res;
      } catch (e) {
        console.error(`[mcp] user ${user.id} ${String(name)} failed:`, e);
        throw e;
      }
    });
  const run = async (fn: () => unknown) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 1) }] };
    } catch (e) {
      if (e instanceof ToolInputError) return { content: [{ type: "text" as const, text: e.message }], isError: true };
      throw e;
    }
  };

  server.registerTool(
    "list_organizations",
    { title: "Your organizations", description: "The companies you can ask about in Efficio.", inputSchema: {}, annotations: READ_ONLY },
    async () => run(() => tools.listOrganizations()),
  );
  server.registerTool(
    "list_bookings",
    {
      title: "List bookings",
      description:
        "Bookings your company tracks, most urgent first (for any other booking number, use get_booking or lookup_booking, which look it up live): vessel, cutoffs, container counts (picked up, delivered, loaded), exceptions and money at risk. Filter by booking number, carrier, vessel or needs_attention.",
      inputSchema: {
        organization: org,
        needs_attention: z.boolean().optional().describe("Only bookings with an exception."),
        search: z.string().max(40).optional().describe("Part of a booking number."),
        carrier: z.string().max(40).optional().describe("Carrier name or SCAC, e.g. Maersk or MAEU."),
        vessel: z.string().max(60).optional().describe("Part of a vessel name."),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50."),
      },
      annotations: READ_ONLY,
    },
    async (a) => run(() => tools.listBookings(a)),
  );
  server.registerTool(
    "get_booking",
    {
      title: "Booking details",
      description:
        "Details of any booking at Port Houston: dates and cutoffs, each container (picked up, delivered, loaded, holds, VGM, storage free time, rolled), containers moved to another booking, exceptions, money breakdown and the carrier's tracking link. Works for bookings the company doesn't track too: those are looked up live from the port (not saved, money estimated with the company's rates, 20 per hour), and the answer says so and offers to track them.",
      inputSchema: { booking_number: z.string().min(1).max(40), organization: org },
      annotations: READ_ONLY,
    },
    async (a) => run(() => tools.getBooking(a)),
  );
  server.registerTool(
    "lookup_booking",
    {
      title: "Look up any booking",
      description:
        "Look up a booking at Port Houston without tracking it: same details as get_booking (dates, cutoffs, containers, holds), live from the port. Use it for bookings the company doesn't track; tracked ones come back from Efficio. Not saved, no alerts; money figures are estimates using the company's own rates. Limited to 20 different bookings per hour per person (re-checking one is free). The result has a track_in_efficio link: offer it if the user wants to keep following the booking.",
      inputSchema: {
        booking_number: z.string().min(1).max(40),
        carrier: z.string().length(4).optional().describe("Carrier SCAC code, e.g. MAEU. Leave out to find it automatically."),
        organization: org,
      },
      annotations: { ...READ_ONLY, openWorldHint: true },
    },
    async (a) => run(() => tools.lookupBooking(a)),
  );
  server.registerTool(
    "track_booking",
    {
      title: "Track bookings",
      description:
        "Start tracking one or more bookings for the company, like the Track button in Efficio: they appear in its bookings list, get refreshed from the port and send alerts. Only when the user asks to track. Can't remove or change bookings. Up to 10 at a time. Returns each booking's outcome (added, already tracked, needs the carrier, error) and details for new ones.",
      inputSchema: {
        booking_numbers: z.array(z.string().min(1).max(40)).min(1).max(10),
        carrier: z.string().length(4).optional().describe("Carrier SCAC code, e.g. MAEU, for all of them. Leave out to find it automatically."),
        organization: org,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (a) =>
      hasScope(scope, SCOPE_TRACK)
        ? run(() => tools.trackBookings(a))
        : {
            content: [{ type: "text" as const, text: "This connection is read-only: it was approved before Efficio allowed tracking. Disconnect Efficio in the AI app and connect again (or create a new access key) to allow it. Meanwhile, the track_in_efficio link from lookup_booking works." }],
            isError: true,
          },
  );
  server.registerTool(
    "list_exceptions",
    {
      title: "What needs attention",
      description: "Bookings with problems (empties not picked up, not delivered before cutoff, holds, no VGM, rolled, storage, detention...), most urgent first, with total money owed and at risk.",
      inputSchema: { organization: org },
      annotations: READ_ONLY,
    },
    async (a) => run(() => tools.listExceptions(a)),
  );
  server.registerTool(
    "upcoming_dates",
    {
      title: "Upcoming dates",
      description: "Key dates in a period: receiving opens, cargo/reefer/hazmat cutoffs, vessel departures, storage free time ending, detention starting. Default: the next 14 days.",
      inputSchema: {
        organization: org,
        days: z.number().int().min(1).max(90).optional(),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Start day, YYYY-MM-DD (Houston). Default today."),
      },
      annotations: READ_ONLY,
    },
    async (a) => run(() => tools.upcomingDates(a)),
  );
  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  server.registerTool(
    "activity_stats",
    {
      title: "Activity and cost",
      description:
        "Averages and totals over your tracked containers: days held (empty picked up → delivered full, what detention is charged on), days at the terminal before loading, how close to the cutoff containers arrive, rolled containers, and estimated cost (detention, chassis, export storage) with your company's rates. Optionally for a period, a carrier or a vessel, and broken down by carrier, vessel, month, trucker or booking. Use it for questions like \"how many days on average are we holding containers?\" or \"what has detention cost us by carrier?\".",
      inputSchema: {
        organization: org,
        from: day.optional().describe("First day (YYYY-MM-DD, Houston), by the container's first gate move."),
        to: day.optional().describe("Last day (YYYY-MM-DD, Houston)."),
        carrier: z.string().max(40).optional().describe("Carrier name or SCAC."),
        vessel: z.string().max(60).optional().describe("Part of a vessel name."),
        group_by: z.enum(["carrier", "vessel", "month", "trucker", "booking"]).optional(),
      },
      annotations: READ_ONLY,
    },
    async (a) => run(() => tools.activity(a)),
  );
  server.registerTool(
    "empty_availability",
    {
      title: "Empties at the port",
      description: "Empty containers in the terminal yards right now, per ocean carrier, terminal and equipment type (20' standard, 40' high cube, reefer...), with change versus about a day earlier. Use for \"are there Maersk 40' high cubes at Bayport?\".",
      inputSchema: { organization: org, carrier: z.string().max(40).optional().describe("Carrier name or SCAC.") },
      annotations: READ_ONLY,
    },
    async (a) => run(() => tools.emptyAvailability(a)),
  );
  server.registerTool(
    "list_vessels",
    { title: "Vessels", description: "Your bookings grouped by vessel, with departure, next cutoff and your container totals per vessel.", inputSchema: { organization: org }, annotations: READ_ONLY },
    async (a) => run(() => tools.listVessels(a)),
  );
  return server;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...OPEN_CORS, ...headers } });

/**
 * Handles one HTTP request to /api/mcp. Accepts an access key (efc_..., D-045) or an OAuth access
 * token (efa_..., D-048). Without either, the 401 points the app at our OAuth metadata, which is
 * how ChatGPT and Claude.ai discover the sign-in.
 */
export async function handleMcpRequest(req: Request, deps: McpDeps, tokens: ApiTokenService, oauth?: OAuthService, base?: string): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: OPEN_CORS });
  const header = req.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  const auth = tokens.authorize(token, deps.accounts) ?? oauth?.authorize(token, deps.accounts) ?? null;
  if (!auth) {
    const metadata = `${(base ?? new URL(req.url).origin).replace(/\/$/, "")}/.well-known/oauth-protected-resource/api/mcp`;
    return json(
      401,
      { jsonrpc: "2.0", error: { code: -32001, message: "Sign in to Efficio: connect from your AI app, or use an access key from Your account → AI assistants." }, id: null },
      { "www-authenticate": `Bearer realm="efficio", resource_metadata="${metadata}", scope="${DEFAULT_SCOPE}"` },
    );
  }
  if (req.method !== "POST") {
    // Stateless server: no server-initiated stream (GET) and no sessions to close (DELETE).
    return json(405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, { allow: "POST" });
  }
  const body = await req.clone().json().catch(() => null) as { method?: string } | null;
  if (body?.method && body.method !== "tools/call") console.log(`[mcp] user ${auth.user.id} ${body.method}${body.method === "initialize" ? ` (connection ${auth.scope.includes("efficio.track") ? "can track" : "read-only"})` : ""}`);
  const server = buildMcpServer(deps, auth.user, auth.scope);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    const res = await transport.handleRequest(req);
    for (const [k, v] of Object.entries(OPEN_CORS)) res.headers.set(k, v);
    return res;
  } finally {
    void server.close();
  }
}

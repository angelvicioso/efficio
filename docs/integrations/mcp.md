# Efficio for AI assistants (MCP)

Stories S-066, S-069, S-070, S-071 · Decisions D-045, D-048, D-049, D-050 · Risk R-028 · Question Q-047

Customers can connect an AI assistant (Claude, ChatGPT, Cursor, VS Code...) to Efficio and ask about their bookings in plain words: "what needs attention this week?", "where are the containers on HOU1003?", "how much detention are we paying?", "how many days on average are we holding containers?", "what did detention cost us by carrier last month?".

## How a customer connects

### ChatGPT or Claude.ai (sign in, nothing to copy)

1. In the AI app, add a custom connector:
   - **ChatGPT:** Settings → Apps (or Connectors) → Create / Add custom app. On some plans this sits under Advanced settings → Developer mode. OpenAI moves this menu often, and which plans allow custom connectors changes; Plus/Pro get read-only connectors, which is all Efficio needs.
   - **Claude.ai:** Settings → Connectors → Add custom connector.
2. Server URL: `https://<efficio>/api/mcp`. Authentication: **OAuth**. Leave client ID and secret empty.
3. The app opens Efficio. Sign in, check the name and the "you go back to" address, click **Allow**.
4. Connected apps are listed under Your account → AI assistants, with **Disconnect**.

How it works (D-048): the MCP endpoint's 401 points to `/.well-known/oauth-protected-resource/api/mcp`, which names Efficio as its own authorization server (`/.well-known/oauth-authorization-server`). Apps register with dynamic client registration (`/api/oauth/register`) or a client ID metadata document (an https `client_id` URL), then use the authorization code flow with PKCE S256 (`/oauth/authorize`, `/api/oauth/token`). Access tokens last 1 hour, refresh tokens 30 days and rotate on each use.

### Developer apps (access key)

1. In Efficio: **Your account → AI assistants → Create access key**. The key (`efc_…`) is shown once, with copy-paste setup for their app.
2. Add the server in their app:
   - **Claude Code:** `claude mcp add --transport http efficio https://<efficio>/api/mcp --header "Authorization: Bearer efc_…"`
   - **Cursor / VS Code / other apps with an MCP JSON config:** `url` + `headers.Authorization`.
   - **Claude Desktop:** through `npx mcp-remote` (needs Node.js). The setup text on the account page has the exact config.

## What it can do

Read-only tools. Each one answers as the key's user, with that company's exception preferences and rates:

| Tool | Answers |
|---|---|
| `list_organizations` | Which company (super admins: all companies) |
| `list_bookings` | Tracked bookings, most urgent first; filters: booking number, carrier, vessel, needs attention |
| `get_booking` | One booking: dates, every container, holds, VGM, storage, rolled, moved containers, money breakdown, carrier tracking link |
| `lookup_booking` | Any booking, live from the port, **without tracking it** (S-070, D-049). Same details as `get_booking`, with money estimated from the company's own rates; nothing saved. 20 per person per hour, logged for super admins. Returns a `track_in_efficio` link that opens Bookings with the number filled in. Tracked bookings come back from Efficio instead. |
| `track_booking` | **Starts tracking** up to 10 bookings for the company, like the Track button (S-071, D-050). The only tool that changes anything; it can only add. Needs the `efficio.track` permission: connections made before 2026-12-30 must reconnect. |
| `list_exceptions` | What needs attention, with total money owed and at risk |
| `upcoming_dates` | Calendar dates in a period (default next 14 days) |
| `list_vessels` | Bookings and container totals per vessel |
| `empty_availability` | Empties in the terminal yards per carrier and type (S-068); carriers see only their own line |
| `activity_stats` | Averages and cost over time (S-067): days holding containers (empty out → delivered), days at the terminal, delivery vs cutoff, rolled, estimated detention/chassis/storage; by carrier, vessel, month, trucker or booking |

Times are written in Houston time with the full date ("Sat 2026-12-19 10:00 AM"). Every answer links back to the booking in Efficio.

## Safety

- **Same access as the app:** a key sees exactly what its user sees. It never sees other companies' bookings (P-001, R-017), and carriers don't get money figures. Unknown and forbidden bookings or organizations get the same answer, so nothing can be probed.
- **Read-only except tracking:** `track_booking` can add bookings to the company's list (D-050); nothing can remove or change them. Older keys and connections are read-only until reconnected.
- **Keys:** stored only as a hash and shown once. At most 10 per person. The owner can revoke them, and the page shows when each was last used. A key stops working when its user is disabled or the company is deactivated.
- **Sign-in (OAuth):** PKCE required, return addresses must match exactly (a wrong one shows an error and never redirects), codes work once within 10 minutes, only token hashes are stored, the approval page can't be framed by other sites. Any app can call itself "ChatGPT" when registering, so the approval page shows the address it returns to.
- **Technical:** stateless Streamable HTTP at `/api/mcp`, JSON responses, official MCP TypeScript SDK.

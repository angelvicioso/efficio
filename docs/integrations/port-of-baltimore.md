# Port of Baltimore: data access research (Q-044, S-062)

Researched 2026-11-28 from public sources. Nothing here has been confirmed with Ports America yet.

## What we know
- **Terminals:** Seagirt Marine Terminal (FIRMS C324) and Dundalk Marine Terminal, run by **Ports America Chesapeake** under a 50-year agreement (2010) with the Maryland Port Administration (MPA).
- **Terminal system: Navis N4**, live since November 2019 at both Seagirt and Dundalk. That's **the same system as Port Houston**, whose API Efficio already uses (`web/src/lib/ports/navis/`).
- **N4 has an API layer** (REST services for bookings, vessel visits, units and gate transactions). Port Houston gives outside companies client credentials for it. Whether Ports America does the same is unknown.
- **What exists for customers today:** a Seagirt web portal (booking and container lookups, availability, last free day, appointments), eModal for trucker registration and RFID, and EDI with shipping lines. Ports America also has "PA Connect", which feeds terminal container data into customers' transportation systems (2020 case study, New Orleans), but there's no public developer portal.
- **Third party:** Terminal49 (paid) says its API covers Seagirt and Dundalk, including availability and last free day.

## Contacts (from public pages)
- Seagirt support: pac.support@portsamerica.com · 410-649-7769
- MPA (port authority) inquiries: via mpa.maryland.gov

## What to ask Ports America Chesapeake
See the draft email in the conversation of 2026-11-28 (also below). The key question: **can we get N4 API client credentials, like Port Houston's**, scoped to our customers' bookings?

## If they say yes
Most of Efficio's Houston connection should carry over, because the system is the same: a second Navis adapter with Baltimore's address and credentials, terminal codes, and Baltimore's own fees. Field names may differ by terminal configuration, so run the connection check first (as with Houston, S-013).

## Sources
- https://container-mag.com/2019/11/18/ports-america-chesapeake-goes-live-navis-n4/
- https://ajot.com/news/new-technology-enhances-efficiency-at-the-port-of-baltimore
- https://mpa.maryland.gov/Pages/seagirt-marine-terminal.aspx
- https://www.portsamerica.com/our-locations/trucker/baltimore-md
- https://www.porttechnology.org/navis_n4_included_in_terminal_upgrade/
- https://terminal49.com/terminals/c324-seagirt-terminal

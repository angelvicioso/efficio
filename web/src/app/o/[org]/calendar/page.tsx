import Link from "next/link";
import { requireOrgAccess } from "@/lib/auth/session";
import { bookingService, exceptionSettingsService } from "@/lib/service";
import {
  CALENDAR_KINDS,
  calendarEvents,
  houstonDay,
  isMonth,
  monthGrid,
  shiftMonth,
  type CalendarEvent,
  type CalendarKind,
} from "@/lib/domain/calendar";
import { formatTime } from "@/lib/format";

export const dynamic = "force-dynamic";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const monthTitle = (m: string) =>
  new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const monthShort = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
const dayTitle = (d: string) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
const kindClass = (k: CalendarKind) => `cal-${k.toLowerCase().replace(/_/g, "-")}`;

/** S-065: each booking's key dates on a month calendar. */
export default async function CalendarPage({ params, searchParams }: { params: Promise<{ org: string }>; searchParams: Promise<{ m?: string }> }) {
  const { org: slug } = await params;
  const { m } = await searchParams;
  const { org } = await requireOrgAccess(slug);
  const now = new Date();
  const today = houstonDay(now);
  const month = isMonth(m) ? m : today.slice(0, 7);
  const ex = exceptionSettingsService().forOrg(org.id);
  const events = calendarEvents(bookingService().list(org), now, ex);
  const byDay = new Map<string, CalendarEvent[]>();
  for (const e of events) byDay.set(e.day, [...(byDay.get(e.day) ?? []), e]);
  const weeks = monthGrid(month);
  const inMonth = events.filter((e) => e.day.startsWith(month));
  const base = `/o/${org.slug}/calendar`;
  const otherMonths = (dir: 1 | -1) => events.filter((e) => (dir > 0 ? e.day.slice(0, 7) > month : e.day.slice(0, 7) < month)).length;

  const Event = ({ e }: { e: CalendarEvent }) => {
    const info = CALENDAR_KINDS[e.kind];
    const where = e.vesselName ?? e.bookings[0].bookingNumber;
    const cls = `cal-ev ${kindClass(e.kind)}${e.severity ? ` cal-${e.severity}` : ""}${e.day < today ? " cal-past" : ""}`;
    const text = (
      <>
        <span className="cal-time">{formatTime(e.at)}</span> <strong>{info.short}</strong> <span className="cal-where">{where}</span>
      </>
    );
    const count = (b: CalendarEvent["bookings"][number]) => (b.containers ? ` (${b.containers} container${b.containers === 1 ? "" : "s"})` : "");
    if (e.bookings.length === 1) {
      const b = e.bookings[0];
      return (
        <Link href={`/o/${org.slug}/bookings/${b.id}`} className={cls} title={`${info.label}: ${b.bookingNumber}${count(b)}. ${info.explain}`}>
          {text}
        </Link>
      );
    }
    return (
      <details className={cls}>
        <summary title={`${info.label}. ${info.explain}`}>
          {text} <span className="cal-n">×{e.bookings.length}</span>
        </summary>
        <ul>
          {e.bookings.map((b) => (
            <li key={b.id}>
              <Link href={`/o/${org.slug}/bookings/${b.id}`} className={b.severity ? `sev-${b.severity}` : undefined}>
                {b.bookingNumber}
              </Link>
              {count(b)}
            </li>
          ))}
        </ul>
      </details>
    );
  };

  return (
    <>
      <section className="intro">
        <h1>Calendar</h1>
        <p className="muted">
          Your bookings’ key dates: receiving, cutoffs, departures, and when free time ends. Bookings on the same vessel share
          one entry. Red and amber mean the booking needs attention. Times are Houston time.
        </p>
      </section>

      <div className="cal-head">
        <Link href={`${base}?m=${shiftMonth(month, -1)}`} className="cal-nav" aria-label="Previous month">
          ‹ {monthShort(shiftMonth(month, -1))}
          {otherMonths(-1) ? <span className="cal-more"> ({otherMonths(-1)} earlier)</span> : null}
        </Link>
        <h2>{monthTitle(month)}</h2>
        <Link href={`${base}?m=${shiftMonth(month, 1)}`} className="cal-nav" aria-label="Next month">
          {monthShort(shiftMonth(month, 1))}
          {otherMonths(1) ? <span className="cal-more"> ({otherMonths(1)} later)</span> : null} ›
        </Link>
        {month !== today.slice(0, 7) && (
          <Link href={base} className="small">
            Today
          </Link>
        )}
      </div>

      <ul className="cal-legend small">
        {(Object.keys(CALENDAR_KINDS) as CalendarKind[]).map((k) => (
          <li key={k} title={CALENDAR_KINDS[k].explain}>
            <span className={`cal-swatch ${kindClass(k)}`} /> {CALENDAR_KINDS[k].label}
          </li>
        ))}
      </ul>

      {events.length === 0 && (
        <p className="empty">
          No dates yet. <Link href={`/o/${org.slug}`}>Track a booking</Link> and its dates will show up here once the port reports them.
        </p>
      )}

      <table className="cal-grid">
        <thead>
          <tr>
            {WEEKDAYS.map((d) => (
              <th key={d}>{d}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((w) => (
            <tr key={w[0]}>
              {w.map((d) => (
                <td key={d} className={`${d.startsWith(month) ? "" : "cal-out"}${d === today ? " cal-today" : ""}`}>
                  <div className="cal-day">{Number(d.slice(8))}</div>
                  {(byDay.get(d) ?? []).map((e) => (
                    <Event key={`${e.kind}${e.at}${e.vesselId ?? e.bookings[0].id}`} e={e} />
                  ))}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>

      <div className="cal-agenda">
        {inMonth.length === 0 && events.length > 0 && <p className="muted">Nothing this month.</p>}
        {[...new Set(inMonth.map((e) => e.day))].map((d) => (
          <section key={d} className={`cal-agenda-day${d === today ? " cal-today" : ""}`}>
            <h3>
              {dayTitle(d)}
              {d === today ? " · Today" : ""}
            </h3>
            {byDay.get(d)!.map((e) => (
              <Event key={`${e.kind}${e.at}${e.vesselId ?? e.bookings[0].id}`} e={e} />
            ))}
          </section>
        ))}
      </div>
    </>
  );
}

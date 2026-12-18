import Link from "next/link";
import { requireOrgAccess } from "@/lib/auth/session";
import { bookingService, emptiesService } from "@/lib/service";
import { changeKey, changeSince, equipmentColumns, type EmptyAvailability } from "@/lib/domain/empties";
import { carrierName } from "@/lib/domain/carriers";
import { TERMINAL_LABELS } from "@/lib/domain/types";
import { formatAgo, formatHouston } from "@/lib/format";

export const dynamic = "force-dynamic";

/** S-068: empty containers at the terminals, per ocean carrier and equipment type. */
export default async function EmptiesPage({ params, searchParams }: { params: Promise<{ org: string }>; searchParams: Promise<{ all?: string }> }) {
  const { org: slug } = await params;
  const { all } = await searchParams;
  const { org } = await requireOrgAccess(slug);
  const service = emptiesService();
  if (!service.latest().current) await service.refreshIfStale();
  else void service.refreshIfStale(2 * 60 * 60_000);
  const { current, dayBefore, error, checkedAt } = service.latest();

  // Carriers see only their own empties (Q-049); exporters see every carrier, theirs first.
  const isCarrier = org.type === "ocean_carrier";
  const mine = new Set(isCarrier ? [org.carrierCode ?? ""] : bookingService().list(org).map((b) => b.carrierCode));
  const showAll = !isCarrier && (all === "1" || mine.size === 0);
  const view: EmptyAvailability | null = current
    ? {
        ...current,
        terminals: current.terminals
          .map((t) => ({
            ...t,
            lines: t.lines
              .filter((l) => (isCarrier || !showAll ? mine.has(l.line) : true))
              .sort((a, b) => Number(mine.has(b.line)) - Number(mine.has(a.line)) || b.available - a.available),
          }))
          .filter((t) => t.lines.length > 0),
      }
    : null;
  const change = current ? changeSince(current, dayBefore) : new Map<string, number>();
  const { columns, other } = view ? equipmentColumns(view) : { columns: [], other: false };
  const base = `/o/${org.slug}/empties`;

  return (
    <>
      <section className="intro">
        <h1>Empties</h1>
        <p className="muted">
          Empty containers in the terminal yards right now, by ocean carrier and type: what truckers can pick up for your
          bookings. {isCarrier ? "You see your own line only." : "Your carriers come first."} Held empties can’t leave the
          terminal yet.
        </p>
        <p className="small muted">
          {checkedAt ? <>Port checked {formatAgo(checkedAt)} ({formatHouston(checkedAt)}). Updates about every 30 minutes.</> : "Not checked yet."}
          {dayBefore && " Change is against about 24 hours earlier."}
        </p>
        {!isCarrier && mine.size > 0 && (
          <p className="small">
            {showAll ? <Link href={base}>Show only my carriers</Link> : <Link href={`${base}?all=1`}>Show all carriers</Link>}
          </p>
        )}
      </section>

      {!service.supported && <p className="empty">This data source doesn’t report empty containers.</p>}
      {error && <p className="form-error">The last check failed: {error}. Showing the reading before it.</p>}
      {current && !current.complete && (
        <p className="callout callout-preview small">The port had more containers than one check reads, so some counts may be low.</p>
      )}
      {service.supported && !current && !error && <p className="empty">No reading yet. Try again in a minute.</p>}
      {view && view.terminals.length === 0 && (
        <p className="empty">
          No empties at the terminals for {isCarrier ? "your line" : "your carriers"} right now.
          {!isCarrier && !showAll && (
            <>
              {" "}
              <Link href={`${base}?all=1`}>Show all carriers</Link>
            </>
          )}
        </p>
      )}

      {view?.terminals.map((t) => (
        <section key={t.terminal ?? "unknown"} className="card">
          <h2>{t.terminal ? TERMINAL_LABELS[t.terminal] : "Terminal not reported"}</h2>
          <div className="table-wrap flat">
            <table className="empties">
              <thead>
                <tr>
                  <th>Carrier</th>
                  {columns.map((c) => (
                    <th key={c} className="num">
                      {c}
                    </th>
                  ))}
                  {other && <th className="num">Other</th>}
                  <th className="num">Available</th>
                  <th className="num">Held</th>
                  {dayBefore && <th className="num">vs yesterday</th>}
                </tr>
              </thead>
              <tbody>
                {t.lines.map((l) => {
                  const rest = Object.entries(l.types).filter(([k]) => !columns.includes(k)).reduce((s, [, n]) => s + n, 0);
                  const d = change.get(changeKey(t.terminal, l.line));
                  return (
                    <tr key={l.line} className={mine.has(l.line) && !isCarrier ? "mine" : undefined}>
                      <td>
                        {carrierName(l.line)} <span className="muted small mono">{l.line}</span>
                      </td>
                      {columns.map((c) => (
                        <td key={c} className={`num${(l.types[c] ?? 0) === 0 ? " muted" : ""}`}>
                          {l.types[c] ?? "—"}
                        </td>
                      ))}
                      {other && <td className="num">{rest || "—"}</td>}
                      <td className="num">
                        <strong>{l.available}</strong>
                      </td>
                      <td className="num muted">{l.onHold || "—"}</td>
                      {dayBefore && <td className={`num ${d && d < 0 ? "down" : d && d > 0 ? "up" : "muted"}`}>{d ? (d > 0 ? `+${d}` : d) : "—"}</td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      <p className="muted small">
        From the port’s container inventory: empties in the yard, by the line that owns them. Carriers may still reserve
        empties for particular customers, so check the release with your carrier.
      </p>
    </>
  );
}

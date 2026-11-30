import Link from "next/link";
import { requireOrgAccess } from "@/lib/auth/session";
import { canManageTeam } from "@/lib/auth/permissions";
import { exceptionSettingsService } from "@/lib/service";
import { DEFAULT_EXCEPTION_SETTINGS, EXCEPTION_LABELS } from "@/lib/domain/exceptions";
import { PREFERENCE_ROWS } from "@/lib/domain/exceptionPreferences";
import { ActionForm } from "../../../../ActionForm";
import { saveExceptionSettingsAction } from "../../actions";

export const dynamic = "force-dynamic";

const hours = (h: number) => `${h} hour${h === 1 ? "" : "s"}${h >= 48 && h % 24 === 0 ? ` (${h / 24} days)` : ""}`;

export default async function ExceptionPreferencesPage({ params }: { params: Promise<{ org: string }> }) {
  const { org: slug } = await params;
  const { user, org } = await requireOrgAccess(slug);
  const editable = canManageTeam(user, org);
  const service = exceptionSettingsService();
  const { numbers, off } = service.overrides(org.id);
  const current = service.forOrg(org.id);
  const isCarrier = org.type === "ocean_carrier";

  const rows = PREFERENCE_ROWS.map((r) => {
    const meta = EXCEPTION_LABELS[r.kind];
    const on = !off.includes(r.kind);
    return (
      <tr key={r.kind} className={on ? undefined : "pref-off"}>
        <td className="pref-toggle">
          <label className="switch">
            <input type="checkbox" name={`on:${r.kind}`} value="yes" defaultChecked={on} disabled={!editable} aria-label={`Show “${meta.label}”`} />
            <span>Show</span>
          </label>
        </td>
        <th scope="row">
          <span className={`pref-name sev-${meta.severity}`}>{meta.label}</span>
          <div className="pref-rule small">
            {r.setting ? (
              <>
                {r.before}{" "}
                <input
                  name={r.setting}
                  inputMode="decimal"
                  className="pref-hours"
                  defaultValue={numbers[r.setting] ?? ""}
                  placeholder={String(DEFAULT_EXCEPTION_SETTINGS[r.setting])}
                  disabled={!editable}
                  aria-label={`${meta.label}: hours`}
                />{" "}
                {r.after}
                {r.hint && <span className="muted"> ({r.hint})</span>}
                <div className="muted">
                  {numbers[r.setting] !== undefined
                    ? `Yours: ${hours(current[r.setting])} · default ${hours(DEFAULT_EXCEPTION_SETTINGS[r.setting])}`
                    : `Using the default: ${hours(DEFAULT_EXCEPTION_SETTINGS[r.setting])}`}
                </div>
              </>
            ) : (
              <>
                {r.note}{" "}
                {r.link === "rates" && !isCarrier && (
                  <>
                    Now {current.detentionFreeDays} days. <Link href={`/o/${org.slug}/preferences/rates`}>Change on Rates</Link>
                  </>
                )}
              </>
            )}
          </div>
        </th>
      </tr>
    );
  });

  const body = (
    <section className="card">
      <table className="compact pref-table">
        <tbody>{rows}</tbody>
      </table>
    </section>
  );

  return (
    <>
      <section className="intro">
        <h1>Exceptions</h1>
        <p className="muted">
          Choose which exceptions {org.name} sees and when they start. They apply to everyone at {org.name}: the Needs attention
          panel, the bookings list, and alert emails. Turning one off also stops its emails. Other companies following the same
          bookings keep their own settings.
        </p>
      </section>
      {editable ? (
        <ActionForm action={saveExceptionSettingsAction} submitLabel="Save exceptions" className="stack">
          <input type="hidden" name="org" value={org.slug} />
          {body}
          <p className="muted small">Leave a box blank to use the default. 24 hours = 1 day, 48 = 2 days, 72 = 3 days.</p>
        </ActionForm>
      ) : (
        <div className="stack">
          {body}
          <p className="muted small">Only your company’s admins can change these.</p>
        </div>
      )}
    </>
  );
}

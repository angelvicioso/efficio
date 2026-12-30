import Link from "next/link";
import { NavMenu } from "../../NavMenu";
import { ORG_TYPES } from "@/lib/auth/accounts";
import { canManageTeam } from "@/lib/auth/permissions";
import { requireOrgAccess } from "@/lib/auth/session";

export default async function OrgLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ org: string }>;
}) {
  const { org: slug } = await params;
  const { user, org } = await requireOrgAccess(slug);
  return (
    <>
      {user.isSuperAdmin && (
        <div className="admin-banner">
          You’re viewing <strong>{org.name}</strong> as a super admin. Changes you make here affect this customer.{" "}
          <Link href="/admin">Back to all organizations</Link>
        </div>
      )}
      {org.deactivatedAt && (
        <div className="callout" role="status">
          <strong>{org.name} is deactivated.</strong> Its people can’t sign in and its bookings aren’t being checked.{" "}
          <Link href={`/o/${org.slug}/team`}>Reactivate or delete</Link>
        </div>
      )}
      <div className="org-header">
        <div>
          <div className="muted small">
            {ORG_TYPES[org.type]}
            {org.carrierCode && ` · ${org.carrierCode}`}
          </div>
          <div className="org-name">{org.name}</div>
        </div>
        <nav className="org-nav" aria-label="Organization">
          <Link href={`/o/${org.slug}`}>Bookings</Link>
          <Link href={`/o/${org.slug}/vessels`}>Vessels</Link>
          <Link href={`/o/${org.slug}/calendar`}>Calendar</Link>
          <Link href={`/o/${org.slug}/empties`}>Empties</Link>
          {org.type !== "ocean_carrier" && <Link href={`/o/${org.slug}/carriers`}>Carriers</Link>}
          <NavMenu label="Preferences">
              <Link href={`/o/${org.slug}/preferences/exceptions`}>Exceptions</Link>
              {org.type !== "ocean_carrier" && <Link href={`/o/${org.slug}/preferences/rates`}>Rates</Link>}
              <Link href="/account#ai">AI assistants (MCP)</Link>
          </NavMenu>
          {canManageTeam(user, org) && <Link href={`/o/${org.slug}/team`}>Team</Link>}
        </nav>
      </div>
      {children}
    </>
  );
}

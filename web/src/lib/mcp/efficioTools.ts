import type { AccountService, Organization, User } from "@/lib/auth/accounts";
import { canAccessOrg } from "@/lib/auth/permissions";
import { BookingError, LOOKUP_LIMIT_PER_HOUR, type BookingService, type TrackedBooking } from "@/lib/bookings";
import type { RatesService } from "@/lib/ratesService";
import type { ExceptionSettingsService } from "@/lib/exceptionSettingsService";
import { attentionRank, bookingExceptions, worstSeverity, type ExceptionOptions } from "@/lib/domain/exceptions";
import { bookingExposure, totalExposure } from "@/lib/domain/exposure";
import { containerProgress, remainingToPickUp, type ContainerProgress } from "@/lib/domain/containers";
import { cargoCutoff, receivingStatus } from "@/lib/domain/status";
import { groupByVessel } from "@/lib/domain/vessels";
import { carrierName, carrierTrackingLink } from "@/lib/domain/carriers";
import { CALENDAR_KINDS, calendarEvents, houstonDay } from "@/lib/domain/calendar";
import { CONTAINER_STAGE_LABELS, TERMINAL_LABELS, sizeTypeLabel, type Container, type PortBookingSnapshot } from "@/lib/domain/types";
import type { Rates } from "@/lib/domain/rates";
import { ACTIVITY_NOTES, activityStats, type ActivityGroupBy } from "@/lib/domain/activity";

/**
 * What an AI assistant can ask Efficio over MCP (S-066). Read-only, and always as the key's
 * user: the same organizations, bookings and numbers they see in the app (P-001, R-017).
 * Each function returns plain data; the MCP server turns it into tool results.
 */
export interface McpDeps {
  /** Latest reading of empties at the terminals (S-068). Optional so older callers still work. */
  empties?: { latest(): { current: import("@/lib/domain/empties").EmptyAvailability | null; dayBefore: import("@/lib/domain/empties").EmptyAvailability | null; checkedAt: string | null } };
  accounts: AccountService;
  bookings: BookingService;
  rates: RatesService;
  exceptionSettings: ExceptionSettingsService;
  /** Public address, for links back into Efficio. */
  linkBase: string;
  now?: () => Date;
}

/** A problem worth telling the assistant about in words (wrong org, unknown booking). */
export class ToolInputError extends Error {}

const parts = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "numeric",
  minute: "2-digit",
  weekday: "short",
});

/** "Sat 2026-12-19 10:00 AM": Houston time, unambiguous for a model to read. */
export function houstonTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const p = Object.fromEntries(parts.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.dayPeriod}`;
}

export class EfficioTools {
  constructor(
    private readonly deps: McpDeps,
    private readonly user: User,
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** The organizations this user may ask about. */
  organizations(): Organization[] {
    if (this.user.isSuperAdmin) return this.deps.accounts.listOrganizations().filter((o) => !o.deactivatedAt);
    const own = this.user.orgId === null ? null : this.deps.accounts.getOrganization(this.user.orgId);
    return own && !own.deactivatedAt ? [own] : [];
  }

  /** The org a tool call is about: the user's own, or the one named (super admins must name one). */
  resolveOrg(slug?: string | null): Organization {
    const wanted = slug?.trim().toLowerCase();
    if (!wanted) {
      const mine = this.organizations();
      if (!this.user.isSuperAdmin && mine.length === 1) return mine[0];
      throw new ToolInputError("Say which organization: pass its slug from list_organizations.");
    }
    const org = this.deps.accounts.getOrganizationBySlug(wanted);
    // Unknown and forbidden look the same, so slugs can't be probed.
    if (!org || org.deactivatedAt || !canAccessOrg(this.user, org)) {
      throw new ToolInputError(`No organization "${wanted}" that you can see. Use list_organizations.`);
    }
    return org;
  }

  private context(slug?: string | null) {
    const org = this.resolveOrg(slug);
    const ex: ExceptionOptions = this.deps.exceptionSettings.forOrg(org.id);
    // Carriers don't get money at risk in the app either (D-040).
    const rates: Rates | null = org.type === "ocean_carrier" ? null : this.deps.rates.forOrg(org.id);
    return { org, ex, rates, list: this.deps.bookings.list(org) };
  }

  private link(org: Organization, path = ""): string {
    return `${this.deps.linkBase.replace(/\/$/, "")}/o/${org.slug}${path}`;
  }

  private summary(org: Organization, b: TrackedBooking, ex: ExceptionOptions, rates: Rates | null) {
    const now = this.now();
    const snap = b.latest?.data ?? null;
    const p = containerProgress(snap);
    const exposure = rates ? bookingExposure(b, rates, now, ex) : null;
    return {
      booking_number: b.bookingNumber,
      carrier: `${carrierName(b.carrierCode)} (${b.carrierCode})`,
      on_file_at_terminal: snap?.onFile ?? false,
      status: snap ? receivingStatus(snap, now).label : "Waiting for port data",
      vessel: snap?.vesselVisit ? `${snap.vesselVisit.vesselName}${snap.vesselVisit.voyage ? ` / ${snap.vesselVisit.voyage}` : ""}` : null,
      terminal: snap?.terminal ? TERMINAL_LABELS[snap.terminal] : null,
      receiving_opens: houstonTime(snap?.receivingOpensAt),
      cargo_cutoff: houstonTime(snap ? cargoCutoff(snap) : null),
      vessel_departs: houstonTime(snap?.vesselVisit?.etd),
      containers: this.accounting(snap, p),
      exceptions: bookingExceptions(b, now, ex).map((e) => ({ severity: e.severity, issue: e.title, detail: e.detail })),
      // Always present when money applies, so $0 reads as "nothing owed", not "unavailable".
      ...(exposure ? { money_usd: { already_owed: Math.round(exposure.accrued), at_risk: Math.round(exposure.atRisk) } } : {}),
      ...(exposure && !exposure.accrued && !exposure.atRisk ? { money_note: this.noMoneyReason(snap, rates!) } : {}),
      port_data_checked: houstonTime(b.latest?.fetchedAt),
      ...(b.latest?.error ? { port_error: b.latest.error } : {}),
      efficio_link: this.link(org, `/bookings/${b.id}`),
    };
  }

  /**
   * Container counts that add up: booked = loaded + at terminal (not loaded) + out on the street +
   * never picked up. Boxes moved to another booking are listed separately and not in these counts,
   * except that the port's own pickup tally may still include them (noted when it does).
   */
  private accounting(snap: PortBookingSnapshot | null, p: ContainerProgress) {
    const moved = snap?.movedOff?.length ?? 0;
    const notPickedUp = remainingToPickUp(p);
    return {
      booked: p.booked,
      picked_up_empty: p.pickedUp,
      delivered_to_terminal: p.atTerminal,
      loaded_on_vessel: p.loaded,
      at_terminal_not_loaded: Math.max(0, p.atTerminal - p.loaded),
      out_not_returned: Math.max(0, p.pickedUp - p.atTerminal),
      never_picked_up: notPickedUp,
      ...(moved ? { moved_to_another_booking: moved } : {}),
      ...(moved
        ? {
            note:
              `${moved} container(s) moved to another booking (see moved_to_another_booking). The port's pickup count for this booking ` +
              `can still include them, so out_not_returned may count a moved box. never_picked_up are booked boxes nobody collected.`,
          }
        : {}),
    };
  }

  private noMoneyReason(snap: PortBookingSnapshot | null, rates: Rates): string {
    const timed = (snap?.containers ?? []).filter((c) => c.emptyPickedUpAt).length;
    if (!snap?.containers?.length) return "$0: no containers recorded at the port yet.";
    if (!timed) {
      const deliveredFull = (snap.containers ?? []).some((c) => c.fullGateInAt);
      return deliveredFull
        ? "$0 for chassis because chassis days can't be counted from port data: the port has the full containers coming in but no empty pickups, so the empties were picked up outside the terminal (usually a carrier depot). Not missing data; the trucker's or depot's records show those days."
        : "$0: the port has no empty pickup times for these containers, so chassis days can't be counted.";
    }
    return `$0: no charges at your rates (e.g. every box back within ${rates.chassisFreeDays} free chassis day(s), no storage or roll risk).`;
  }

  listOrganizations() {
    return {
      organizations: this.organizations().map((o) => ({ slug: o.slug, name: o.name, type: o.type })),
      ...(this.user.isSuperAdmin ? { note: "You are a super admin: pass an organization slug to the other tools." } : {}),
    };
  }

  listBookings(input: { organization?: string; needs_attention?: boolean; search?: string; carrier?: string; vessel?: string; limit?: number }) {
    const { org, ex, rates, list } = this.context(input.organization);
    const now = this.now();
    const q = (s?: string) => s?.trim().toLowerCase() || null;
    const search = q(input.search);
    const carrier = q(input.carrier);
    const vessel = q(input.vessel);
    const matches = list.filter((b) => {
      const snap = b.latest?.data;
      if (search && !b.bookingNumber.toLowerCase().includes(search)) return false;
      if (carrier && !`${b.carrierCode} ${carrierName(b.carrierCode)}`.toLowerCase().includes(carrier)) return false;
      if (vessel && !(snap?.vesselVisit?.vesselName ?? "").toLowerCase().includes(vessel)) return false;
      if (input.needs_attention && !worstSeverity(bookingExceptions(b, now, ex))) return false;
      return true;
    });
    matches.sort((a, b) => attentionRank(a, now, ex) - attentionRank(b, now, ex) || a.bookingNumber.localeCompare(b.bookingNumber));
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    return {
      organization: org.name,
      total_tracked: list.length,
      matching: matches.length,
      ...(matches.length > limit ? { showing: limit, note: "Narrow with search, carrier, vessel or needs_attention to see the rest." } : {}),
      bookings: matches.slice(0, limit).map((b) => this.summary(org, b, ex, rates)),
    };
  }

  async getBooking(input: { booking_number: string; organization?: string }) {
    const { org, ex, rates, list } = this.context(input.organization);
    const wanted = input.booking_number.trim().toUpperCase();
    const found = list.filter((b) => b.bookingNumber.toUpperCase() === wanted);
    // Not tracked: look it up live instead (S-070), so assistants that only know get_booking still
    // answer. Same limit, log and privacy as lookup_booking.
    if (found.length === 0) return this.lookupBooking({ booking_number: wanted, organization: org.slug });
    return { organization: org.name, already_tracked: true, bookings: found.map((b) => this.detail(org, b, ex, rates)) };
  }

  private detail(org: Organization, b: TrackedBooking, ex: ExceptionOptions, rates: Rates | null) {
    const now = this.now();
    const snap = b.latest?.data ?? null;
    const exposure = rates ? bookingExposure(b, rates, now, ex) : null;
    const tracking = carrierTrackingLink(b.carrierCode, b.bookingNumber);
    return {
      ...this.summary(org, b, ex, rates),
      booked_equipment: (snap?.equipment ?? []).map((e) => `${e.quantity} × ${sizeTypeLabel(e.sizeType)} (${e.sizeType})`),
      all_cutoffs: (snap?.cutoffs ?? []).map((c) => ({ kind: c.kind, at: houstonTime(c.at) })),
      vessel_progress: snap?.vesselProgress
        ? {
            phase: snap.vesselProgress.phase,
            arrived: houstonTime(snap.vesselProgress.arrivedAt),
            departed: houstonTime(snap.vesselProgress.departedAt),
            berth: snap.vesselProgress.berth,
          }
        : null,
      late_gate: snap?.lateGate ?? [],
      container_list: (snap?.containers ?? []).map((c) => this.container(c, snap?.vesselVisit?.id ?? null)),
      ...(snap?.movedOff?.length
        ? {
            moved_to_another_booking: snap.movedOff.map((c) => ({
              container: c.number,
              picked_up_under_this_booking: houstonTime(c.emptyPickedUpAt),
              on_other_booking_since: houstonTime(c.seenOnOtherBookingAt),
              ...(c.now
                ? {
                    now: {
                      status: c.now.stage ? CONTAINER_STAGE_LABELS[c.now.stage] : "unknown",
                      vessel: c.now.vessel ? [c.now.vessel.name ?? c.now.vessel.id, c.now.vessel.voyage].filter(Boolean).join(" / ") : null,
                      full_in_at_terminal: houstonTime(c.now.fullGateInAt),
                      loaded: houstonTime(c.now.loadedAt),
                    },
                  }
                : {}),
              note: "Not counted on this booking (status, money). Efficio shows only this box's own status on its new booking, never that booking's number or other details.",
            })),
          }
        : {}),
      ...(exposure && exposure.lines.length
        ? { money_breakdown_usd: exposure.lines.map((l) => ({ type: l.kind === "accrued" ? "already owed" : "at risk", item: l.label, amount: Math.round(l.amount * 100) / 100, how: l.formula })) }
        : {}),
      ...(tracking ? { carrier_tracking_link: tracking.url } : {}),
    };
  }

  /**
   * Asks the port about any booking once, without tracking it (S-070, D-049). Tracked bookings
   * are answered from Efficio (free, and with money). Others: a live look-up, rate limited and
   * logged, money estimated with the asking company's rates, plus a link to track it.
   */
  async lookupBooking(input: { booking_number: string; carrier?: string; organization?: string }) {
    const { org, ex, rates, list } = this.context(input.organization);
    const wanted = input.booking_number.trim().toUpperCase();
    const carrier = input.carrier?.trim().toUpperCase() || undefined;
    const tracked = list.filter((b) => b.bookingNumber.toUpperCase() === wanted && (!carrier || b.carrierCode === carrier));
    if (tracked.length) {
      return { organization: org.name, already_tracked: true, note: "Your company already tracks this booking; this is Efficio's latest reading.", bookings: tracked.map((b) => this.detail(org, b, ex, rates)) };
    }
    let r;
    try {
      r = await this.deps.bookings.lookupOnce(org, { bookingNumber: wanted, carrierCode: carrier }, { userId: this.user.id, orgId: org.id }, this.now());
    } catch (e) {
      if (e instanceof BookingError) throw new ToolInputError(e.message);
      throw e;
    }
    const pseudo: TrackedBooking = {
      id: 0,
      carrierCode: r.carrierCode,
      bookingNumber: r.bookingNumber,
      createdAt: r.snapshot.fetchedAt,
      access: { role: "exporter", status: "claimed", via: "party", since: 0 } as TrackedBooking["access"],
      latest: r.snapshot,
      previous: null,
    };
    // Money with the asking company's own rates (Preferences → Rates): an estimate, since the
    // booking's real shipper may pay different rates. Carriers get none, as in the app (D-040).
    const d: Record<string, unknown> = this.detail(org, pseudo, ex, rates);
    delete d.efficio_link;
    if (rates) {
      d.money_note = `${d.money_note ? `${d.money_note} ` : ""}Money figures are estimates using ${org.name}'s rates (Preferences → Rates); the booking's actual charges depend on who holds it and their rates.`;
    }
    const track = new URLSearchParams({ track: r.bookingNumber, carrier: r.carrierCode });
    return {
      organization: org.name,
      already_tracked: false,
      looked_up_live: true,
      note: `${r.reused ? "Reused from a look-up in the last 10 minutes (not counted). " : ""}One-off look-up straight from the port: not tracked, so no alerts or history. Limit: ${LOOKUP_LIMIT_PER_HOUR} different bookings per hour; re-checking one already looked up this hour is free. To follow it, offer to track it (track_booking), or the track_in_efficio link.`,
      track_in_efficio: this.link(org, `?${track}`),
      ...d,
    };
  }

  /** Starts tracking bookings for the org, as the Track button does (S-071, D-050). */
  async trackBookings(input: { booking_numbers: string[]; carrier?: string; organization?: string }) {
    const org = this.resolveOrg(input.organization);
    const carrierCode = org.type === "ocean_carrier" ? (org.carrierCode ?? "") : (input.carrier?.trim().toUpperCase() ?? "");
    const results = await this.deps.bookings.addMany(org, { carrierCode, text: input.booking_numbers.slice(0, 10).join("\n") }, this.user.id);
    const { ex, rates, list } = this.context(org.slug);
    const label: Record<string, string> = { added: "now tracked", already: "already tracked", needs_carrier: "needs the carrier", invalid: "not a booking number", error: "couldn't add" };
    return {
      organization: org.name,
      results: results.map((r) => {
        const b = r.id ? list.find((x) => x.id === r.id) : undefined;
        return {
          booking_number: r.bookingNumber,
          outcome: label[r.outcome] ?? r.outcome,
          ...(r.note ? { note: r.note } : {}),
          ...(b && r.outcome === "added" ? { booking: this.summary(org, b, ex, rates) } : b ? { efficio_link: this.link(org, `/bookings/${b.id}`) } : {}),
        };
      }),
    };
  }

  private container(c: Container, bookedVessel: string | null) {
    const rolled = c.plannedVessel && bookedVessel && c.plannedVessel.id !== bookedVessel && c.stage !== "LOADED_ON_VESSEL";
    return {
      number: c.number,
      type: sizeTypeLabel(c.sizeType) || c.sizeType || null,
      stage: CONTAINER_STAGE_LABELS[c.stage],
      empty_picked_up: houstonTime(c.emptyPickedUpAt),
      delivered_full: houstonTime(c.fullGateInAt),
      loaded: houstonTime(c.loadedAt),
      ...(c.holds?.length ? { holds: c.holds } : {}),
      ...(c.vgmVerifiedAt !== undefined ? { vgm_submitted: c.vgmVerifiedAt ? houstonTime(c.vgmVerifiedAt) : "not submitted" } : {}),
      ...(rolled ? { rolled_to_vessel: c.plannedVessel!.name ?? c.plannedVessel!.id } : {}),
      ...(c.lastFreeDay ? { storage_free_until: houstonTime(c.lastFreeDay) } : {}),
      ...(c.reefer ? { reefer: c.reefer } : {}),
      ...(c.hazardous ? { hazardous: true } : {}),
      ...(c.trucker ? { trucker: c.trucker } : {}),
      ...(c.yardPosition ? { yard_position: c.yardPosition } : {}),
      ...(c.bookingUnconfirmed ? { note: "The port can't yet confirm this container is still on this booking." } : {}),
    };
  }

  listExceptions(input: { organization?: string }) {
    const { org, ex, rates, list } = this.context(input.organization);
    const now = this.now();
    const flagged = list
      .map((b) => ({ b, exceptions: bookingExceptions(b, now, ex) }))
      .filter((x) => x.exceptions.length > 0)
      .sort((a, b) => attentionRank(a.b, now, ex) - attentionRank(b.b, now, ex));
    const money = rates ? totalExposure(list, rates, now, ex) : null;
    return {
      organization: org.name,
      bookings_tracked: list.length,
      bookings_needing_attention: flagged.length,
      critical: flagged.filter((x) => worstSeverity(x.exceptions) === "critical").length,
      ...(money ? { money_usd: { already_owed: Math.round(money.accrued), at_risk: Math.round(money.atRisk) } } : {}),
      note: "Thresholds come from this company's Preferences → Exceptions.",
      bookings: flagged.map((x) => this.summary(org, x.b, ex, rates)),
    };
  }

  upcomingDates(input: { organization?: string; days?: number; from?: string }) {
    const { org, ex, list } = this.context(input.organization);
    const now = this.now();
    const days = Math.min(Math.max(Math.round(input.days ?? 14), 1), 90);
    const from = input.from && /^\d{4}-\d{2}-\d{2}$/.test(input.from) ? input.from : houstonDay(now);
    const end = new Date(Date.parse(`${from}T12:00:00Z`) + (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const events = calendarEvents(list, now, ex).filter((e) => e.day >= from && e.day <= end);
    return {
      organization: org.name,
      from,
      to: end,
      dates: events.map((e) => ({
        when: houstonTime(e.at),
        what: CALENDAR_KINDS[e.kind].label,
        vessel: e.vesselName,
        bookings: e.bookings.map((b) => (b.containers ? `${b.bookingNumber} (${b.containers} container${b.containers === 1 ? "" : "s"})` : b.bookingNumber)),
        ...(e.severity ? { attention: e.severity } : {}),
      })),
      calendar_link: this.link(org, "/calendar"),
    };
  }

  activity(input: { organization?: string; from?: string; to?: string; carrier?: string; vessel?: string; group_by?: ActivityGroupBy }) {
    const { org, rates, list } = this.context(input.organization);
    if (input.from && input.to && input.from > input.to) throw new ToolInputError("from must be on or before to.");
    return {
      organization: org.name,
      ...activityStats(list, rates, this.now(), { from: input.from, to: input.to, carrier: input.carrier, vessel: input.vessel, groupBy: input.group_by }),
      ...(rates ? { your_rates_used: { detention_free_days: rates.detentionFreeDays, detention_days_4_to_6: rates.detentionDay4to6, detention_day_7_plus: rates.detentionDay7plus, chassis_per_day: rates.chassisPerDay, chassis_free_days: rates.chassisFreeDays } } : {}),
      notes: ACTIVITY_NOTES,
      rates_link: this.link(org, "/preferences/rates"),
    };
  }

  emptyAvailability(input: { organization?: string; carrier?: string }) {
    const { org, list } = this.context(input.organization);
    const reading = this.deps.empties?.latest();
    if (!reading?.current) throw new ToolInputError("No reading of empty containers yet. Try again in a few minutes.");
    const { current, dayBefore } = reading;
    const before = new Map<string, number>();
    for (const t of dayBefore?.terminals ?? []) for (const l of t.lines) before.set(`${t.terminal}|${l.line}`, l.available);
    // Carriers see only their own line (Q-049); exporters see every carrier.
    const own = org.type === "ocean_carrier" ? (org.carrierCode ?? "").toUpperCase() : null;
    const want = input.carrier?.trim().toLowerCase() || null;
    const mine = new Set(list.map((b) => b.carrierCode));
    return {
      organization: org.name,
      checked: houstonTime(current.fetchedAt),
      ...(current.complete ? {} : { note: "The port had more containers than one check reads; some counts may be low." }),
      terminals: current.terminals
        .map((t) => ({
          terminal: t.terminal ? TERMINAL_LABELS[t.terminal] : "Not reported",
          carriers: t.lines
            .filter((l) => (own ? l.line === own : true))
            .filter((l) => !want || `${l.line} ${carrierName(l.line)}`.toLowerCase().includes(want))
            .map((l) => ({
              carrier: `${carrierName(l.line)} (${l.line})`,
              ...(mine.has(l.line) ? { you_have_bookings_with_them: true } : {}),
              available: l.available,
              by_type: l.types,
              held: l.onHold,
              ...(dayBefore ? { change_vs_about_24h_ago: l.available - (before.get(`${t.terminal}|${l.line}`) ?? 0) } : {}),
            })),
        }))
        .filter((t) => t.carriers.length > 0),
      notes: ["Empties in the terminal yards by owning line. Carriers may reserve empties for particular customers; confirm the release with the carrier."],
      empties_link: this.link(org, "/empties"),
    };
  }

  listVessels(input: { organization?: string }) {
    const { org, ex, list } = this.context(input.organization);
    const now = this.now();
    const { vessels, unassigned } = groupByVessel(list, now);
    return {
      organization: org.name,
      vessels: vessels.map((v) => ({
        vessel: v.vesselName,
        terminal: v.terminal ? TERMINAL_LABELS[v.terminal] : null,
        arrives: houstonTime(v.eta),
        departs: houstonTime(v.etd),
        next_cargo_cutoff: v.nextCutoff ? houstonTime(v.nextCutoff.at) : null,
        your_bookings: v.bookings.map((b) => b.bookingNumber),
        your_containers: { booked: v.containers.booked, picked_up_empty: v.containers.pickedUp, delivered_to_terminal: v.containers.atTerminal, loaded_on_vessel: v.containers.loaded },
        bookings_needing_attention: v.bookings.filter((b) => worstSeverity(bookingExceptions(b, now, ex))).length,
      })),
      not_on_a_vessel_yet: unassigned.map((b) => b.bookingNumber),
    };
  }
}

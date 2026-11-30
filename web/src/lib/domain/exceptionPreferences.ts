import type { ExceptionKind } from "./exceptions";

/** How each exception's setting reads on Preferences → Exceptions (S-063). */
export const EXCEPTION_NUMBER_LABELS = {
  pickupHours: "Empties not picked up",
  deliverHours: "Containers not delivered",
  vgmHours: "VGM missing",
  holdCriticalHours: "Container on hold",
  storageHours: "Storage charges",
  scheduleChangeHours: "Vessel schedule changed",
  cutoffEarlierHours: "Cutoff moved earlier",
} as const;

export type PreferenceRow =
  | { kind: ExceptionKind; setting: keyof typeof EXCEPTION_NUMBER_LABELS; before: string; after: string; hint?: string }
  | { kind: ExceptionKind; setting: null; note: string; link?: "rates" };

/** One row per exception, in the order they appear on the page. */
export const PREFERENCE_ROWS: PreferenceRow[] = [
  { kind: "EMPTIES_NOT_PICKED_UP", setting: "pickupHours", before: "Show when the cargo cutoff is within", after: "hours and empties are still at the depot or terminal" },
  { kind: "NOT_DELIVERED", setting: "deliverHours", before: "Show when the cargo cutoff is within", after: "hours and containers aren't at the terminal yet" },
  { kind: "VGM_MISSING", setting: "vgmHours", before: "Show when the cargo cutoff is within", after: "hours and a delivered container has no VGM" },
  { kind: "ON_HOLD", setting: "holdCriticalHours", before: "Always shown. Becomes critical when the cargo cutoff is within", after: "hours (a warning before that)" },
  { kind: "STORAGE", setting: "storageHours", before: "Warn", after: "hours before a container's free time at the terminal ends (critical once it has ended)" },
  { kind: "DETENTION", setting: null, note: "Shows when an empty is out longer than your carrier's free days, set on the Rates page.", link: "rates" },
  { kind: "VESSEL_SCHEDULE_CHANGED", setting: "scheduleChangeHours", before: "Show when the vessel's departure moves by", after: "hours or more" },
  { kind: "CUTOFF_MOVED_EARLIER", setting: "cutoffEarlierHours", before: "Show when the cargo cutoff moves earlier by", after: "hours or more", hint: "0 shows any change" },
  { kind: "CUTOFF_PASSED_NOT_DELIVERED", setting: null, note: "Shows as soon as the cargo cutoff passes with containers missing and the vessel hasn't sailed." },
  { kind: "ROLLED", setting: null, note: "Shows as soon as the terminal plans a container on a different vessel." },
  { kind: "NO_UPDATE", setting: null, note: "Shows when the last check with the port failed." },
];

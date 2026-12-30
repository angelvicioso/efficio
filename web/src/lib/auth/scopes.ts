/**
 * What an AI connection may do (S-071, D-050). Everything reads; "track" also lets it start
 * tracking bookings for the user's company, as the Track button does. Nothing can remove or
 * change bookings. Connections approved before tracking existed stay read-only.
 */
export const SCOPE_READ = "efficio.read";
export const SCOPE_TRACK = "efficio.track";
export const ALL_SCOPES = [SCOPE_READ, SCOPE_TRACK] as const;
export const DEFAULT_SCOPE = ALL_SCOPES.join(" ");

export function hasScope(scope: string | null | undefined, wanted: string): boolean {
  return (scope ?? SCOPE_READ).split(/\s+/).includes(wanted);
}

/** An authenticated AI connection: who it acts for and what it may do. */
export interface AiAuth<U> {
  user: U;
  scope: string;
}

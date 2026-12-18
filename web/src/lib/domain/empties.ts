import type { Terminal } from "./types";
import { sizeTypeLabel } from "./types";

/**
 * Empty containers at the terminals, per ocean carrier (S-068): what an exporter can pick up.
 * Built from the port's container inventory; counts only, never container numbers.
 */
export interface EmptyUnit {
  /** Carrier SCAC when known (MAEU), else the port's own line code. */
  line: string;
  sizeType: string;
  terminal: Terminal | null;
  /** A hold stops it leaving the terminal right now. */
  onHold: boolean;
}

export interface LineEmpties {
  line: string;
  /** Count per equipment type, by friendly name ("40' high cube"). */
  types: Record<string, number>;
  available: number;
  onHold: number;
}

export interface TerminalEmpties {
  terminal: Terminal | null;
  lines: LineEmpties[];
}

export interface EmptyAvailability {
  source: string;
  fetchedAt: string;
  /** False when the port had more records than one reading fetches; counts may be low. */
  complete: boolean;
  terminals: TerminalEmpties[];
}

export function aggregateEmpties(units: EmptyUnit[]): TerminalEmpties[] {
  const byTerminal = new Map<Terminal | null, Map<string, LineEmpties>>();
  for (const u of units) {
    const lines = byTerminal.get(u.terminal) ?? new Map<string, LineEmpties>();
    byTerminal.set(u.terminal, lines);
    const l = lines.get(u.line) ?? { line: u.line, types: {}, available: 0, onHold: 0 };
    lines.set(u.line, l);
    if (u.onHold) {
      l.onHold++;
      continue;
    }
    const label = sizeTypeLabel(u.sizeType) || "Unknown";
    l.types[label] = (l.types[label] ?? 0) + 1;
    l.available++;
  }
  const order = (t: Terminal | null) => (t === "BAYPORT" ? 0 : t === "BARBOURS_CUT" ? 1 : 2);
  return [...byTerminal.entries()]
    .sort((a, b) => order(a[0]) - order(b[0]))
    .map(([terminal, lines]) => ({ terminal, lines: [...lines.values()].sort((a, b) => b.available - a.available || a.line.localeCompare(b.line)) }));
}

/** Equipment types in the order to show them: most common first. */
export function equipmentColumns(a: EmptyAvailability, max = 6): { columns: string[]; other: boolean } {
  const totals = new Map<string, number>();
  for (const t of a.terminals) for (const l of t.lines) for (const [k, n] of Object.entries(l.types)) totals.set(k, (totals.get(k) ?? 0) + n);
  const sorted = [...totals.entries()].sort((x, y) => y[1] - x[1]).map(([k]) => k);
  return { columns: sorted.slice(0, max), other: sorted.length > max };
}

/** Available empties of one carrier, matching an equipment type, per terminal (for a booking's hint). */
export function emptiesFor(a: EmptyAvailability, line: string, sizeType?: string): { terminal: Terminal | null; count: number }[] {
  const label = sizeType ? sizeTypeLabel(sizeType) : null;
  return a.terminals
    .map((t) => {
      const l = t.lines.find((x) => x.line.toUpperCase() === line.toUpperCase());
      return { terminal: t.terminal, count: l ? (label ? (l.types[label] ?? 0) : l.available) : 0 };
    })
    .filter((x) => x.count > 0);
}

/** Change per line and terminal since an earlier reading: available now minus then. */
export function changeSince(now: EmptyAvailability, before: EmptyAvailability | null): Map<string, number> {
  const m = new Map<string, number>();
  if (!before) return m;
  const key = (t: Terminal | null, line: string) => `${t ?? "?"}|${line}`;
  const prev = new Map<string, number>();
  for (const t of before.terminals) for (const l of t.lines) prev.set(key(t.terminal, l.line), l.available);
  for (const t of now.terminals) for (const l of t.lines) m.set(key(t.terminal, l.line), l.available - (prev.get(key(t.terminal, l.line)) ?? 0));
  return m;
}
export const changeKey = (t: Terminal | null, line: string) => `${t ?? "?"}|${line}`;

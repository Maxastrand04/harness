import type { RunSnapshot, StationState } from "../engine/snapshot.ts";
import { STATION_LOOKS } from "./look.ts";
import type { Row, Section } from "./section.ts";

/**
 * Say what the pane shows about a run: its state machine's name, how many
 * stations passed, and a row per station with its state. Call it at every
 * drawing. While a station runs, its row changes every second.
 *
 * @param run The folder's latest run, or `undefined` when it has had none.
 * @param now The time now, in milliseconds since the epoch.
 * @returns The section to draw. Without a run, its one row says there is none.
 */
export function runSection(run: RunSnapshot | undefined, now: number): Section {
  if (run === undefined) {
    return {
      title: "Harness",
      note: undefined,
      rows: [{ symbol: undefined, colour: undefined, text: "No run in this folder", note: undefined }],
    };
  }

  const names = Object.keys(run.machine.stations);
  const done = names.filter((name) => run.stations[name] === "pass").length;

  return {
    title: run.machine.name,
    note: `${done} of ${names.length} done`,
    rows: names.map((name) => stationRow(name, run.stations[name] ?? "pending", run.enteredAt, now)),
  };
}

function stationRow(name: string, state: StationState, enteredAt: number | undefined, now: number): Row {
  const look = STATION_LOOKS[state];
  const symbol = pickSymbol(look.symbols, now);
  const note = state === "running" && enteredAt !== undefined ? `${look.word} ${formatElapsed(now - enteredAt)}` : look.word;
  return { symbol, colour: look.colour, text: name, note };
}

function pickSymbol(symbols: readonly string[], now: number): string | undefined {
  if (symbols.length === 0) return undefined;
  if (symbols.length === 1) return symbols[0];
  const tick = Math.floor(now / 1_000);
  const index = ((tick % symbols.length) + symbols.length) % symbols.length;
  return symbols[index];
}

function formatElapsed(milliseconds: number): string {
  const totalSeconds = Math.floor(Math.max(0, milliseconds) / 1_000);
  if (totalSeconds < 3_600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

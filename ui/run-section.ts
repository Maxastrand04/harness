import type { RunSnapshot } from "../engine/snapshot.ts";
import type { Section } from "./section.ts";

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
  throw new Error("Not implemented");
}

import type { StationState } from "../engine/snapshot.ts";

/** A colour as six-digit hex, so it draws the same in every host and theme. */
export type Hex = `#${string}`;

/** How the pane shows a station in one state. */
export interface StationLook {
  /** The symbols that lead the row, one character each. More than one turns through them, one a second. */
  readonly symbols: readonly string[];
  /** The row's colour. `undefined` makes the row dim. */
  readonly colour: Hex | undefined;
  /** The word that names the state in the row. */
  readonly word: string;
}

const CYAN: Hex = "#06b6d4";
const GREEN: Hex = "#22c55e";
const RED: Hex = "#ef4444";
const YELLOW: Hex = "#eab308";

/** The colour of a config problem or a refused start or answer. */
export const PROBLEM_COLOUR: Hex = RED;

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** How the pane shows a station, for each state it can be in. */
export const STATION_LOOKS: Readonly<Record<StationState, StationLook>> = {
  pending: { symbols: ["○"], colour: undefined, word: "not started" },
  running: { symbols: SPINNER, colour: CYAN, word: "running" },
  pass: { symbols: ["✓"], colour: GREEN, word: "done" },
  fail: { symbols: ["✗"], colour: RED, word: "failed" },
  halt: { symbols: ["✗"], colour: RED, word: "halted" },
  paused: { symbols: ["‖"], colour: YELLOW, word: "paused" },
  stopped: { symbols: ["■"], colour: YELLOW, word: "stopped" },
};

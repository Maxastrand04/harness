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

/** How the pane shows a station, for each state it can be in. */
export const STATION_LOOKS: Readonly<Record<StationState, StationLook>> = {
  pending: { symbols: ["○"], colour: undefined, word: "not started" },
  running: {
    symbols: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
    colour: "#06b6d4", // cyan
    word: "running",
  },
  pass: { symbols: ["✓"], colour: "#22c55e", word: "done" }, // green
  fail: { symbols: ["✗"], colour: "#ef4444", word: "failed" }, // red
  halt: { symbols: ["✗"], colour: "#ef4444", word: "halted" }, // red
  stopped: { symbols: ["■"], colour: "#eab308", word: "stopped" }, // yellow
};

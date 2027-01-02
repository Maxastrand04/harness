import type { Hex } from "./look.ts";

/**
 * One titled part of the pane, such as the run's stations. It says what to
 * show, and each host draws it in its own way (ADR-0030).
 */
export interface Section {
  /** A dim line above the title, such as the name of the run's worktree. `undefined` shows none. */
  readonly above: string | undefined;
  /** The section's heading, such as the state machine's name. */
  readonly title: string;
  /** A short text beside the title, such as `1 of 3 done`. `undefined` shows none. */
  readonly note: string | undefined;
  /** The section's rows, from the top. */
  readonly rows: readonly Row[];
}

/** One line of a section, such as a station. */
export interface Row {
  /** The one character that leads the row. `undefined` shows none. */
  readonly symbol: string | undefined;
  /** The colour of the symbol and text. `undefined` makes the row dim. */
  readonly colour: Hex | undefined;
  /** What the row is about, such as a station's name. */
  readonly text: string;
  /** A short text after it, such as a state and a timer. `undefined` shows none. */
  readonly note: string | undefined;
}

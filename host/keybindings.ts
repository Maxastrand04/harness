/** One key with the modifiers held while it is pressed, the same for every host. */
export interface KeyPress {
  /** A lowercase letter, a digit, a punctuation mark other than `+`, or a key's name, such as `enter` or `pageup`. */
  readonly key: string;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly cmd: boolean;
}

/** What the user presses to run an action: one key press, or several in a row for a sequence. */
export type Chord = readonly [KeyPress, ...KeyPress[]];

/**
 * Read a chord as the global config spells it, such as `ctrl+h` or
 * `ctrl+x h` (ADR-0031). A host calls it for its own defaults and for what the
 * user set.
 *
 * @param text The chord as written.
 * @returns The key presses in order, or `undefined` when the text is not a chord.
 */
export function parseChord(text: string): Chord | undefined {
  throw new Error("Not implemented");
}

/** Every action the user can bind, the same names in every host (ADR-0015). The order is the order problems are reported in. */
export const ACTIONS = [
  "pane.toggle",
  "pane.focus",
  "pane.newRun",
  "pane.back",
  "pane.start",
  "pane.sendAnswer",
] as const;

/** The name of something the user can do to the pane with a key press. */
export type Action = (typeof ACTIONS)[number];

/** Why an action the user set, or a default, is off or ignored. */
export type KeybindingProblemKind = "unknown-action" | "invalid-chord" | "refused-chord" | "shared-chord";

/** One thing wrong with the user's keybindings. */
export interface KeybindingProblem {
  /** What kind of problem it is. */
  readonly kind: KeybindingProblemKind;
  /** What is wrong, in words for the user, naming every action and chord involved. */
  readonly message: string;
}

/** What `resolveKeybindings` needs to know. */
export interface ResolveKeybindingsOptions {
  /** The global config's `keybindings` section as written. */
  readonly keybindings: Readonly<Record<string, string>>;
  /** The host's own default chord for every action (ADR-0032). */
  readonly defaults: Readonly<Record<Action, string>>;
  /** Says why the host can't bind an action to a chord, in words for the user, or `undefined` when it can. */
  readonly refusal: (action: Action, chord: Chord) => string | undefined;
}

/** Which chord runs each action, and what the user has to be told. */
export interface ResolvedKeybindings {
  /** The chord of every action that is on. An action that is off has none. */
  readonly chords: Readonly<Partial<Record<Action, Chord>>>;
  /** Every problem found, for the host to show the user. */
  readonly problems: readonly KeybindingProblem[];
}

/**
 * Settle which chord runs each action, from what the user set and the host's
 * defaults. A host calls it once, when it loads, and shows the user every
 * problem it reports.
 *
 * @param options What the user set, the host's defaults and what the host can't bind.
 * @returns The chord of every action that is on, and every problem found.
 */
export function resolveKeybindings(options: ResolveKeybindingsOptions): ResolvedKeybindings {
  throw new Error("Not implemented");
}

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

/** Every modifier's name, in the order a chord is written out. */
const MODIFIERS = ["ctrl", "alt", "shift", "cmd"] as const;

const NAMED_KEYS: ReadonlySet<string> = new Set([
  "enter",
  "escape",
  "tab",
  "space",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "pageup",
  "pagedown",
  "home",
  "end",
]);

/** One printable ASCII character, other than a space, a capital letter or `+`. */
const CHARACTER_KEY = /^(?![A-Z+])[!-~]$/;

/**
 * Read a chord as the global config spells it, such as `ctrl+h` or
 * `ctrl+x h` (ADR-0031). A host calls it for its own defaults and for what the
 * user set.
 *
 * @param text The chord as written.
 * @returns The key presses in order, or `undefined` when the text is not a chord.
 */
export function parseChord(text: string): Chord | undefined {
  const presses: KeyPress[] = [];
  for (const part of text.split(" ")) {
    const press = parsePress(part);
    if (press === undefined) return undefined;
    presses.push(press);
  }
  const [first, ...rest] = presses;
  return first === undefined ? undefined : [first, ...rest];
}

function parsePress(text: string): KeyPress | undefined {
  const held = text.split("+");
  const key = held.pop() ?? "";
  if (!NAMED_KEYS.has(key) && !CHARACTER_KEY.test(key)) return undefined;
  const isEachKnown = held.every((name) => MODIFIERS.some((modifier) => modifier === name));
  if (!isEachKnown || new Set(held).size < held.length) return undefined;
  return {
    key,
    ctrl: held.includes("ctrl"),
    alt: held.includes("alt"),
    shift: held.includes("shift"),
    cmd: held.includes("cmd"),
  };
}

/**
 * Write a chord in the global config's spelling (ADR-0031), such as to name it
 * to the user.
 *
 * @param chord The chord to write.
 * @returns The chord's text, the same for equal chords however the user ordered their modifiers.
 */
export function formatChord(chord: Chord): string {
  return chord
    .map((press) => [...MODIFIERS.filter((modifier) => press[modifier]), press.key].join("+"))
    .join(" ");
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

/** An action and the chord it asks for, before actions on the same chord are settled. */
interface Binding {
  readonly action: Action;
  readonly chord: Chord;
  readonly isUserSet: boolean;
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
  const problems = unknownActions(options.keybindings);
  const byChord = new Map<string, Binding[]>();
  for (const action of ACTIONS) {
    const binding = bindingOf(action, options);
    if ("kind" in binding) {
      problems.push(binding);
      continue;
    }
    const text = formatChord(binding.chord);
    byChord.set(text, [...(byChord.get(text) ?? []), binding]);
  }

  const chords: Partial<Record<Action, Chord>> = {};
  for (const [text, bindings] of byChord) {
    const winner = winnerOf(bindings);
    if (winner !== undefined) chords[winner.action] = winner.chord;
    if (bindings.length > 1) problems.push(sharedChord(text, bindings, winner));
  }
  return { chords, problems };
}

function unknownActions(keybindings: ResolveKeybindingsOptions["keybindings"]): KeybindingProblem[] {
  return Object.keys(keybindings)
    .filter((name) => !ACTIONS.some((action) => action === name))
    .map((name) => ({ kind: "unknown-action", message: `Unknown keybinding action "${name}"` }));
}

/** The chord one action asks for, or why it can't have it. */
function bindingOf(
  action: Action,
  { keybindings, defaults, refusal }: ResolveKeybindingsOptions,
): Binding | KeybindingProblem {
  const userText = Object.hasOwn(keybindings, action) ? keybindings[action] : undefined;
  const text = userText ?? defaults[action];
  const chord = parseChord(text);
  if (chord === undefined) return { kind: "invalid-chord", message: `Invalid chord "${text}" for ${action}` };
  const reason = refusal(action, chord);
  if (reason !== undefined) return { kind: "refused-chord", message: reason };
  return { action, chord, isUserSet: userText !== undefined };
}

/** The one action that gets a chord: the only one asking for it, or the only one the user set. */
function winnerOf(bindings: readonly Binding[]): Binding | undefined {
  const claims = bindings.length === 1 ? bindings : bindings.filter(({ isUserSet }) => isUserSet);
  return claims.length === 1 ? claims[0] : undefined;
}

function sharedChord(text: string, bindings: readonly Binding[], winner: Binding | undefined): KeybindingProblem {
  const losers = bindings
    .filter((binding) => binding !== winner)
    .map(({ action }) => action)
    .join(", ");
  const message =
    winner === undefined ? `${losers} share the chord "${text}"` : `${winner.action} takes "${text}" from ${losers}`;
  return { kind: "shared-chord", message };
}

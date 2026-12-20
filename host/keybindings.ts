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
const MODIFIERS = new Set(["ctrl", "alt", "shift", "cmd"]);

const NAMED_KEYS = new Set([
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

function isValidKey(key: string): boolean {
  if (NAMED_KEYS.has(key)) return true;
  if (key.length !== 1) return false;
  const code = key.charCodeAt(0);
  if (code < 0x21 || code > 0x7e) return false;
  if (code >= 0x41 && code <= 0x5a) return false; // uppercase A-Z
  return key !== "+";
}

function parsePress(part: string): KeyPress | undefined {
  if (part === "") return undefined;
  const tokens = part.split("+");
  if (tokens.some((token) => token === "")) return undefined;
  const key = tokens[tokens.length - 1]!;
  if (!isValidKey(key)) return undefined;

  let ctrl = false;
  let alt = false;
  let shift = false;
  let cmd = false;

  for (let i = 0; i < tokens.length - 1; i += 1) {
    const mod = tokens[i]!;
    if (!MODIFIERS.has(mod)) return undefined;
    if (mod === "ctrl") {
      if (ctrl) return undefined;
      ctrl = true;
    } else if (mod === "alt") {
      if (alt) return undefined;
      alt = true;
    } else if (mod === "shift") {
      if (shift) return undefined;
      shift = true;
    } else if (mod === "cmd") {
      if (cmd) return undefined;
      cmd = true;
    }
  }

  return { key, ctrl, alt, shift, cmd };
}

export function parseChord(text: string): Chord | undefined {
  if (text === "") return undefined;
  const parts = text.split(" ");
  const presses: KeyPress[] = [];
  for (const part of parts) {
    const press = parsePress(part);
    if (press === undefined) return undefined;
    presses.push(press);
  }
  const [first, ...rest] = presses;
  return first === undefined ? undefined : [first, ...rest];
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
const ACTION_SET = new Set<string>(ACTIONS);

function formatPress(press: KeyPress): string {
  const parts: string[] = [];
  if (press.ctrl) parts.push("ctrl");
  if (press.alt) parts.push("alt");
  if (press.shift) parts.push("shift");
  if (press.cmd) parts.push("cmd");
  parts.push(press.key);
  return parts.join("+");
}

function formatChord(chord: Chord): string {
  return chord.map(formatPress).join(" ");
}

interface Candidate {
  readonly action: Action;
  readonly chord: Chord;
  readonly raw: string;
  readonly source: "user" | "default";
  readonly signature: string;
}

export function resolveKeybindings(options: ResolveKeybindingsOptions): ResolvedKeybindings {
  const { keybindings, defaults, refusal } = options;
  const problems: KeybindingProblem[] = [];

  for (const name of Object.keys(keybindings)) {
    if (!ACTION_SET.has(name)) {
      problems.push({ kind: "unknown-action", message: `Unknown keybinding action "${name}"` });
    }
  }

  const candidates: Candidate[] = [];
  for (const action of ACTIONS) {
    const isUser = Object.hasOwn(keybindings, action);
    const raw = isUser ? keybindings[action]! : defaults[action];
    const chord = parseChord(raw);
    if (chord === undefined) {
      problems.push({ kind: "invalid-chord", message: `Invalid chord "${raw}" for ${action}` });
      continue;
    }
    const reason = refusal(action, chord);
    if (reason !== undefined) {
      problems.push({ kind: "refused-chord", message: reason });
      continue;
    }
    candidates.push({
      action,
      chord,
      raw,
      source: isUser ? "user" : "default",
      signature: formatChord(chord),
    });
  }

  const bySignature = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const group = bySignature.get(candidate.signature);
    if (group === undefined) bySignature.set(candidate.signature, [candidate]);
    else group.push(candidate);
  }

  const chords: Partial<Record<Action, Chord>> = {};
  for (const [signature, group] of bySignature) {
    if (group.length === 1) {
      const only = group[0]!;
      chords[only.action] = only.chord;
      continue;
    }
    const userGroup = group.filter((entry) => entry.source === "user");
    const defaultGroup = group.filter((entry) => entry.source === "default");
    if (userGroup.length === 1 && defaultGroup.length >= 1) {
      const winner = userGroup[0]!;
      chords[winner.action] = winner.chord;
      const displaced = defaultGroup.map((entry) => entry.action).join(", ");
      problems.push({
        kind: "shared-chord",
        message: `${winner.action} takes "${signature}" from ${displaced}`,
      });
    } else {
      const names = group.map((entry) => entry.action).join(", ");
      problems.push({
        kind: "shared-chord",
        message: `${names} share the chord "${signature}"`,
      });
    }
  }

  return { chords, problems };
}

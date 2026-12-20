import { readKeybindings } from "../../engine/config.ts";
import type { Host } from "../host.ts";
import { resolveKeybindings } from "../keybindings.ts";
import type { Action, Chord, KeyPress, ResolvedKeybindings } from "../keybindings.ts";

/** Claude Code's default chord for every action (ADR-0032). Change one here to change it everywhere. */
export const DEFAULT_CHORDS: Readonly<Record<Action, string>> = {
  "pane.toggle": "alt+h",
  "pane.focus": "alt+j",
  "pane.newRun": "n",
  "pane.back": "b",
  "pane.start": "s",
  "pane.sendAnswer": "a",
};

const PROMPT_ACTIONS = new Set<Action>(["pane.toggle", "pane.focus"]);
const UNREACHABLE_CTRL = new Set(["c", "d", "z"]);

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

function isPlainLetter(press: KeyPress): boolean {
  return !press.ctrl && !press.alt && !press.shift && !press.cmd && press.key.length === 1 && press.key >= "a" && press.key <= "z";
}

function isUnmodifiedSingleKey(press: KeyPress): boolean {
  return !press.ctrl && !press.alt && !press.shift && !press.cmd && press.key.length === 1;
}

function claudeCodeRefusal(action: Action, chord: Chord): string | undefined {
  const label = formatChord(chord);
  if (chord.some((press) => press.cmd)) {
    return `${action} cannot use "${label}" in Claude Code because mods never hear cmd`;
  }
  if (chord.some((press) => press.ctrl && !press.alt && !press.shift && !press.cmd && UNREACHABLE_CTRL.has(press.key))) {
    return `${action} cannot use "${label}" in Claude Code because mods never hear that chord`;
  }
  if (PROMPT_ACTIONS.has(action)) {
    if (chord.length > 1) {
      const last = chord[chord.length - 1]!;
      if (!isPlainLetter(last)) {
        return `${action} cannot use "${label}" in Claude Code because a sequence must end in a letter`;
      }
      return undefined;
    }
    const [press] = chord;
    if (!press.ctrl && !press.alt && press.key.length === 1) {
      return `${action} cannot use "${label}" in Claude Code because it would block typing`;
    }
    return undefined;
  }
  if (chord.length > 1 || !isUnmodifiedSingleKey(chord[0])) {
    return `${action} cannot use "${label}" in Claude Code because an in-pane action needs a single key`;
  }
  return undefined;
}

/**
 * Work out which chord runs each action in Claude Code. Call it once, when the
 * session starts. It tells the user about everything in their keybindings that
 * is ignored or off.
 *
 * @param host The session's host, which the global config is read through.
 * @param tell Shows the user one line of text, such as in a toast.
 * @returns The chord of every action that is on.
 */
export async function loadKeybindings(host: Host, tell: (text: string) => void): Promise<ResolvedKeybindings["chords"]> {
  const read = await readKeybindings(host);
  if (!read.ok) {
    for (const problem of read.problems) tell(problem.message);
    return resolveKeybindings({ keybindings: {}, defaults: DEFAULT_CHORDS, refusal: claudeCodeRefusal }).chords;
  }
  const resolved = resolveKeybindings({
    keybindings: read.keybindings,
    defaults: DEFAULT_CHORDS,
    refusal: claudeCodeRefusal,
  });
  for (const problem of resolved.problems) tell(problem.message);
  return resolved.chords;
}

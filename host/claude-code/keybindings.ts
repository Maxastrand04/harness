import { readKeybindings } from "../../engine/config.ts";
import type { Host } from "../host.ts";
import { formatChord, resolveKeybindings } from "../keybindings.ts";
import type { Action, Chord, KeyPress, ResolvedKeybindings } from "../keybindings.ts";

/**
 * Claude Code's default chord for every action (ADR-0032). Change one here to
 * change it everywhere. The prompt's chords hold ctrl and not alt, since macOS
 * Terminal types a symbol for Option with a letter unless the user changes a
 * setting.
 */
export const DEFAULT_CHORDS: Readonly<Record<Action, string>> = {
  "pane.toggle": "ctrl+q",
  "pane.focus": "ctrl+f",
  "pane.newRun": "n",
  "pane.back": "b",
  "pane.start": "s",
  "pane.sendAnswer": "a",
};

/** The actions the user runs from the prompt. The others run only inside the pane. */
const PROMPT_ACTIONS: ReadonlySet<Action> = new Set<Action>(["pane.toggle", "pane.focus"]);

/** The keys that, pressed with ctrl alone, Claude Code never passes to a mod (ADR-0033). */
const UNHEARD_WITH_CTRL: ReadonlySet<string> = new Set(["c", "d", "z"]);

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
  const resolved = resolveKeybindings({
    keybindings: read.ok ? read.keybindings : {},
    defaults: DEFAULT_CHORDS,
    refusal,
  });
  const { problems } = read.ok ? resolved : read;
  for (const { message } of problems) tell(message);
  return resolved.chords;
}

/** Why Claude Code can't run an action on a chord, in words for the user, or `undefined` when it can. */
function refusal(action: Action, chord: Chord): string | undefined {
  const reason = unheardReason(chord) ?? (PROMPT_ACTIONS.has(action) ? promptReason(chord) : inPaneReason(chord));
  return reason && `${action} cannot use "${formatChord(chord)}" in Claude Code because ${reason}`;
}

function unheardReason(chord: Chord): string | undefined {
  if (chord.some(({ cmd }) => cmd)) return "mods never hear cmd";
  const isUnheard = chord.some(({ key, ctrl, alt, shift }) => ctrl && !alt && !shift && UNHEARD_WITH_CTRL.has(key));
  return isUnheard ? "mods never hear that chord" : undefined;
}

function promptReason(chord: Chord): string | undefined {
  const [first] = chord;
  const last = chord.at(-1) ?? first;
  if (chord.length > 1) {
    return isPlainCharacter(last) && /[a-z]/.test(last.key) ? undefined : "a sequence must end in a letter";
  }
  return first.ctrl || first.alt ? undefined : "without ctrl or alt it would block typing";
}

function inPaneReason(chord: Chord): string | undefined {
  const isSingleKey = chord.length === 1 && isPlainCharacter(chord[0]);
  return isSingleKey ? undefined : "an in-pane action needs a single key";
}

/** Whether a key press is one character with no modifier held. */
function isPlainCharacter({ key, ctrl, alt, shift, cmd }: KeyPress): boolean {
  return key.length === 1 && !ctrl && !alt && !shift && !cmd;
}

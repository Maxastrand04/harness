import type { Host } from "../host.ts";
import type { Action, ResolvedKeybindings } from "../keybindings.ts";

/** Claude Code's default chord for every action (ADR-0032). Change one here to change it everywhere. */
export const DEFAULT_CHORDS: Readonly<Record<Action, string>> = {
  "pane.toggle": "alt+h",
  "pane.focus": "alt+j",
  "pane.newRun": "n",
  "pane.back": "b",
  "pane.start": "s",
  "pane.sendAnswer": "a",
};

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
  throw new Error("Not implemented");
}

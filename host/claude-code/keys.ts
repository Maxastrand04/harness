import type { EngineInterface, UiKeyInput, UiKeyResult } from "claude-code";
import type { PaneControl } from "./pane.tsx";

/**
 * Act on a key the user pressed in the prompt or the pane, before Claude Code
 * does. The toggle and focus chords open, close and focus the pane, the up and
 * down arrows move between its controls, and Escape leaves a text field. Tells
 * the user when Claude Code already binds one of those chords.
 *
 * @param $ The key hook's mod interface.
 * @param e The key, where it was pressed and what Claude Code binds it to.
 * @param next Lets Claude Code act on the key, or on another action put in its place.
 * @param control What the pane remembers, with the user's chords and the focused control.
 * @returns An empty result, whether the key was taken or passed on.
 */
export async function handleKey(
  $: EngineInterface,
  e: UiKeyInput,
  next: (e: UiKeyInput) => Promise<UiKeyResult>,
  control: PaneControl,
): Promise<UiKeyResult> {
  throw new Error("Not implemented");
}

import type { EngineInterface, UiFocusInput, UiFocusResult, UiKeyInput, UiKeyResult } from "claude-code";
import { formatChord } from "../keybindings.ts";
import type { Chord } from "../keybindings.ts";
import { PANE_ID, focusPane, togglePane } from "./pane.tsx";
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
  for (const action of ["pane.toggle", "pane.focus"] as const) {
    const chord = control.chords[action];
    if (chord === undefined || !matchesChord(e, chord)) continue;
    if (e.action !== undefined) {
      warnTaken($, control, chord, e.action);
      return next(e);
    }
    if (action === "pane.toggle") await togglePane($);
    else await focusPane($);
    return {};
  }

  if (e.component !== "Pane" || hasModifiers(e)) return next(e);
  if (e.key === "down") return next({ ...e, action: "abovePrompt:next" });
  if (e.key === "up") return next({ ...e, action: "abovePrompt:previous" });
  const button = e.key === "escape" ? buttonAfterField(control.focused) : undefined;
  if (button === undefined) return next(e);
  const { deny } = await $.ui.focus({ requestId: PANE_ID, key: button });
  if (deny !== undefined) return next(e);
  control.focused = button;
  return {};
}

/**
 * Follow which of the pane's controls has focus, so `handleKey` knows when the
 * user is in a text field. Call it whenever focus is about to move in the pane.
 *
 * @param e Where focus moves to.
 * @param next Lets Claude Code move focus.
 * @param control What the pane remembers, updated once focus has moved.
 * @returns Claude Code's own result, with the reason when focus stayed where it was.
 */
export async function handleFocus(
  e: UiFocusInput,
  next: (e: UiFocusInput) => Promise<UiFocusResult>,
  control: PaneControl,
): Promise<UiFocusResult> {
  const result = await next(e);
  if (result.deny === undefined) control.focused = e.element;
  return result;
}

function matchesChord(e: UiKeyInput, chord: Chord): boolean {
  if (chord.length > 1) return e.key === formatChord(chord) && !hasModifiers(e);
  const [press] = chord;
  const key = e.key === "return" ? "enter" : e.key;
  return (
    key === press.key &&
    Boolean(e.ctrl) === press.ctrl &&
    Boolean(e.meta) === press.alt &&
    Boolean(e.shift) === press.shift &&
    !press.cmd
  );
}

function hasModifiers(e: UiKeyInput): boolean {
  return Boolean(e.ctrl || e.meta || e.shift);
}

/** Tell the user which Claude Code action owns a chord, once per chord and action. */
function warnTaken($: EngineInterface, control: PaneControl, chord: Chord, owner: string): void {
  const warning = `${formatChord(chord)} is already bound to ${owner} in Claude Code`;
  if (control.shownWarnings.has(warning)) return;
  control.shownWarnings.add(warning);
  $.ui.toast(warning);
}

/** The key of the button that follows a text field, or `undefined` when the control is not a text field. */
function buttonAfterField(control: string | undefined): string | undefined {
  if (control === "answer") return "send-answer";
  return control === "branch" || control?.startsWith("input:") ? "start" : undefined;
}

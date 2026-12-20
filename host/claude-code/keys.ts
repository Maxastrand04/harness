import type { EngineInterface, UiKeyInput, UiKeyResult } from "claude-code";
import type { Chord, KeyPress } from "../keybindings.ts";
import { focusPane, togglePane } from "./pane.tsx";
import type { PaneControl } from "./pane.tsx";

const warnedTaken = new WeakMap<PaneControl, Set<string>>();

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

function matchesChord(e: UiKeyInput, chord: Chord): boolean {
  if (chord.length > 1) {
    return e.key === formatChord(chord) && !e.ctrl && !e.meta && !e.shift;
  }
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
      let seen = warnedTaken.get(control);
      if (seen === undefined) {
        seen = new Set<string>();
        warnedTaken.set(control, seen);
      }
      const label = formatChord(chord);
      const key = `${label}\0${e.action}`;
      if (!seen.has(key)) {
        seen.add(key);
        $.ui.toast(`${label} is already bound to ${e.action} in Claude Code`);
      }
      return next(e);
    }
    if (action === "pane.toggle") await togglePane($);
    else await focusPane($);
    return {};
  }

  if (e.component === "Pane" && !hasModifiers(e)) {
    if (e.key === "down") return next({ ...e, action: "abovePrompt:next" });
    if (e.key === "up") return next({ ...e, action: "abovePrompt:previous" });
    if (e.key === "escape") {
      if (control.focused === "answer") {
        await $.ui.focus({ key: "send-answer" });
        control.focused = "send-answer";
        return {};
      }
      if (control.focused?.startsWith("input:")) {
        await $.ui.focus({ key: "start" });
        control.focused = "start";
        return {};
      }
    }
  }

  return next(e);
}

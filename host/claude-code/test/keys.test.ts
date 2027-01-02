import { describe, expect, test } from "claude-code/testing";
import type { EngineInterface, UiFocusInput, UiFocusResult, UiKeyInput } from "claude-code";
import type { Chord, KeyPress } from "../../keybindings.ts";
import { handleFocus, handleKey } from "../keys.ts";
import { PANE_ID, PaneControl } from "../pane.tsx";

/** One key press, with no modifier held unless it is named. */
function pressed(key: string, ...held: ("ctrl" | "alt" | "shift" | "cmd")[]): KeyPress {
  return {
    key,
    ctrl: held.includes("ctrl"),
    alt: held.includes("alt"),
    shift: held.includes("shift"),
    cmd: held.includes("cmd"),
  };
}

/** Claude Code as far as key handling needs it. */
class FakeClaude {
  pane: { isPlaced: boolean; isFocused: boolean } | undefined;
  draft = "";
  readonly toasts: string[] = [];
  readonly focusedControls: string[] = [];
  /** When false, the pane has no control to give focus to. */
  drawsControls = true;
  asksForKeyboard = false;

  readonly $ = {
    ui: {
      open: async ({ focus }: { id: string; focus?: true }) => {
        this.pane = { isPlaced: true, isFocused: this.pane?.isFocused ?? false };
        this.asksForKeyboard = focus === true;
        return { isPlaced: true };
      },
      close: async () => {
        this.pane = undefined;
      },
      panes: async () =>
        this.pane === undefined ? [] : [{ id: PANE_ID, title: "Harness", isShown: this.pane.isPlaced, ...this.pane }],
      focus: async ({ requestId, key }: { requestId: string; key: string }) => {
        if (requestId !== PANE_ID) return { deny: `no pane ${requestId}` };
        if (!this.drawsControls) return { deny: `${key} is not drawn` };
        this.focusedControls.push(key);
        return {};
      },
      toast: (text: string) => void this.toasts.push(text),
      invalidate: () => {},
    },
    prompt: {
      read: async () => ({ text: this.draft, cursor: this.draft.length }),
      fill: async ({ text, mode = "replace" }: { text: string; mode?: string }) => {
        this.draft = mode === "replace" ? text : this.draft + text;
        return { isFilled: true };
      },
    },
    clock: {
      sleep: async () => {
        if (this.asksForKeyboard && this.pane !== undefined && this.draft === "") this.pane.isFocused = true;
        this.asksForKeyboard = false;
      },
    },
  } as unknown as EngineInterface;
}

const TOGGLE: Chord = [pressed("h", "alt")];
const FOCUS: Chord = [pressed("j", "alt")];

type Key = Pick<UiKeyInput, "key" | "ctrl" | "shift" | "meta" | "action">;

interface Keyboard {
  readonly claude: FakeClaude;
  readonly control: PaneControl;
  readonly passed: UiKeyInput[];
  prompt(key: Key): Promise<void>;
  pane(key: Key): Promise<void>;
}

/** A keyboard with the pane's toggle on alt+h and its focus on alt+j, unless other chords are given. */
function keyboard(chords: PaneControl["chords"] = { "pane.toggle": TOGGLE, "pane.focus": FOCUS }): Keyboard {
  const claude = new FakeClaude();
  const control = new PaneControl();
  control.chords = chords;
  const passed: UiKeyInput[] = [];
  const send = async (e: UiKeyInput): Promise<void> => {
    await handleKey(claude.$, e, async (on) => (passed.push(on), {}), control);
  };
  return {
    claude,
    control,
    passed,
    prompt: (key) => send({ ...key, component: "Prompt", requestId: "site:prompt" }),
    pane: (key) => send({ ...key, component: "Pane", requestId: PANE_ID, plugin: "harness" }),
  };
}

describe("pressing the toggle and focus chords", () => {
  test("toggle opens the pane from the prompt", async () => {
    const keys = keyboard();
    await keys.prompt({ key: "h", meta: true });
    expect(keys.claude.pane).toBeDefined();
  });

  test("toggle closes the pane from inside it", async () => {
    const keys = keyboard();
    keys.claude.pane = { isPlaced: true, isFocused: true };
    await keys.pane({ key: "h", meta: true });
    expect(keys.claude.pane).toBeUndefined();
  });

  test("focus gives the pane the keyboard", async () => {
    const keys = keyboard();
    await keys.prompt({ key: "j", meta: true });
    for (let i = 0; i < 1_000; i += 1) await Promise.resolve();
    expect(keys.claude.pane?.isFocused).toBe(true);
  });

  test("a chord that ran is not passed on", async () => {
    const keys = keyboard();
    await keys.prompt({ key: "h", meta: true });
    expect(keys.passed).toEqual([]);
  });

  test("a sequence runs its action", async () => {
    const keys = keyboard({ "pane.toggle": [pressed("x", "ctrl"), pressed("h")] });
    await keys.prompt({ key: "ctrl+x h" });
    expect(keys.claude.pane).toBeDefined();
  });

  test("a chord on the enter key runs its action", async () => {
    const keys = keyboard({ "pane.toggle": [pressed("enter", "alt")] });
    await keys.prompt({ key: "return", meta: true });
    expect(keys.claude.pane).toBeDefined();
  });

  for (const key of [{ key: "h" }, { key: "h", meta: true, ctrl: true }, { key: "h", meta: true, shift: true }] as const) {
    test(`${JSON.stringify(key)} is passed on and not taken for alt+h`, async () => {
      const keys = keyboard();
      await keys.prompt(key);
      expect(keys.passed).toHaveLength(1);
    });
  }

  test("an action that is off takes no key", async () => {
    const keys = keyboard({});
    await keys.prompt({ key: "h", meta: true });
    expect(keys.passed).toHaveLength(1);
  });
});

describe("a chord Claude Code already binds", () => {
  const TAKEN: PaneControl["chords"] = { "pane.toggle": [pressed("t", "ctrl")] };
  const CTRL_T: Key = { key: "t", ctrl: true, action: "app:toggleTodos" };

  test("runs Claude Code's action", async () => {
    const keys = keyboard(TAKEN);
    await keys.prompt(CTRL_T);
    expect(keys.passed.map(({ action }) => action)).toEqual(["app:toggleTodos"]);
  });

  test("does not run the harness's action", async () => {
    const keys = keyboard(TAKEN);
    await keys.prompt(CTRL_T);
    expect(keys.claude.pane).toBeUndefined();
  });

  test("is named to the user with the action that owns it", async () => {
    const keys = keyboard(TAKEN);
    await keys.prompt(CTRL_T);
    expect(keys.claude.toasts).toEqual([expect.stringMatching(/(?=.*ctrl\+t)(?=.*app:toggleTodos)/)]);
  });

  test("is named only the first time", async () => {
    const keys = keyboard(TAKEN);
    await keys.prompt(CTRL_T);
    await keys.prompt(CTRL_T);
    expect(keys.claude.toasts).toHaveLength(1);
  });
});

describe("moving in the pane", () => {
  test("down moves to the next control", async () => {
    const keys = keyboard();
    await keys.pane({ key: "down", action: "pane:scrollDown" });
    expect(keys.passed.map(({ action }) => action)).toEqual(["abovePrompt:next"]);
  });

  test("up moves to the previous control", async () => {
    const keys = keyboard();
    await keys.pane({ key: "up", action: "pane:scrollUp" });
    expect(keys.passed.map(({ action }) => action)).toEqual(["abovePrompt:previous"]);
  });

  test("a modified arrow in the pane is passed on unchanged", async () => {
    const keys = keyboard();
    await keys.pane({ key: "down", ctrl: true, action: "pane:scrollDown" });
    expect(keys.passed.map(({ action }) => action)).toEqual(["pane:scrollDown"]);
  });

  test("the arrows keep their meaning in the prompt", async () => {
    const keys = keyboard();
    await keys.prompt({ key: "up", action: "history:previous" });
    expect(keys.passed.map(({ action }) => action)).toEqual(["history:previous"]);
  });

  for (const [field, button] of [["answer", "send-answer"], ["input:ticket", "start"], ["branch", "start"]] as const) {
    test(`escape in ${field} moves to ${button}`, async () => {
      const keys = keyboard();
      keys.control.focused = field;
      await keys.pane({ key: "escape" });
      expect(keys.claude.focusedControls).toEqual([button]);
    });
  }

  test("escape in a text field does not leave the pane", async () => {
    const keys = keyboard();
    keys.control.focused = "answer";
    await keys.pane({ key: "escape" });
    expect(keys.passed).toEqual([]);
  });

  test("escape on a button is passed on", async () => {
    const keys = keyboard();
    keys.control.focused = "send-answer";
    await keys.pane({ key: "escape" });
    expect(keys.passed).toHaveLength(1);
  });

  test("a second escape after leaving a text field is passed on", async () => {
    const keys = keyboard();
    keys.control.focused = "answer";
    await keys.pane({ key: "escape" });
    await keys.pane({ key: "escape" });
    expect(keys.passed).toHaveLength(1);
  });
});

describe("leaving a text field that is gone", () => {
  test("escape is passed on", async () => {
    const keys = keyboard();
    keys.control.focused = "answer";
    keys.claude.drawsControls = false;
    await keys.pane({ key: "escape" });
    expect(keys.passed).toHaveLength(1);
  });

  test("a reset pane has no focused control", () => {
    const control = new PaneControl();
    control.focused = "answer";
    control.reset();
    expect(control.focused).toBeUndefined();
  });
});

describe("following focus in the pane", () => {
  /** Move focus to a control, or to one of Claude Code's own when none is given. */
  async function moveTo(control: PaneControl, element: string | undefined, result: UiFocusResult = {}) {
    const e = { component: "Pane", requestId: PANE_ID, element, origin: { kind: "person" } } as UiFocusInput;
    return handleFocus(e, async () => result, control);
  }

  test("remembers the control that got focus", async () => {
    const control = new PaneControl();
    await moveTo(control, "answer");
    expect(control.focused).toBe("answer");
  });

  test("forgets it when focus moves to one of Claude Code's own controls", async () => {
    const control = new PaneControl();
    control.focused = "answer";
    await moveTo(control, undefined);
    expect(control.focused).toBeUndefined();
  });

  test("keeps the earlier control when the move is refused", async () => {
    const control = new PaneControl();
    control.focused = "answer";
    await moveTo(control, "send-answer", { deny: "another move came first" });
    expect(control.focused).toBe("answer");
  });

  test("lets Claude Code move focus", async () => {
    expect(await moveTo(new PaneControl(), "answer", { deny: "no" })).toEqual({ deny: "no" });
  });
});

import { describe, expect, test } from "claude-code/testing";
import type { Engine } from "claude-code/testing";
import type { EngineInterface, On, UiKeyInput } from "claude-code";
import { MissingFileError } from "../../host.ts";
import type { Host } from "../../host.ts";
import type { Chord, KeyPress } from "../../keybindings.ts";
import { loadKeybindings } from "../keybindings.ts";
import { handleKey } from "../keys.ts";
import { PANE_ID, PaneControl, focusPane, togglePane } from "../pane.tsx";

const PROJECT = "/work/shop";
const CONFIG = "/home/user/.config/harness/config.json";
const PING = "mcp__test__ping";

/** A valid global config with the given keybindings. */
function configText(keybindings: Record<string, string> = {}): string {
  const station = { skill: "build-it", runner: "claude", model: "opus" };
  return JSON.stringify({
    runners: { claude: {} },
    stations: { build: station },
    stateMachines: {
      quick: { start: "build", defaultVisitLimit: 1, stations: { build: {} } },
      ticketed: {
        start: "build",
        defaultVisitLimit: 1,
        inputs: { ticket: { required: true } },
        stations: { build: {} },
      },
    },
    keybindings,
  });
}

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

// ---------------------------------------------------------------------------
// Loading the chords
// ---------------------------------------------------------------------------

/** Load the chords from a config file's text, or from no file, with everything the user is told. */
async function load(text: string | undefined) {
  const told: string[] = [];
  const host = {
    readTextFile: async (path: string) => {
      if (path !== CONFIG || text === undefined) throw new MissingFileError(path);
      return text;
    },
    environmentVariable: async () => undefined,
    homeFolder: async () => "/home/user",
  } as Partial<Host> as Host;
  const chords = await loadKeybindings(host, (line) => void told.push(line));
  return { chords, told };
}

describe("loading the chords", () => {
  test("gives every action a chord without a global config", async () => {
    /** The mod's keys work before the user has configured anything. */
    const { chords } = await load(undefined);
    expect(Object.keys(chords).sort()).toEqual(
      ["pane.back", "pane.focus", "pane.newRun", "pane.sendAnswer", "pane.start", "pane.toggle"],
    );
  });

  test("tells the user nothing without a global config", async () => {
    /** Having no config is not a mistake. */
    expect((await load(undefined)).told).toEqual([]);
  });

  test("starts no default with ctrl+x", async () => {
    /** Claude Code starts its own sequences with ctrl+x. */
    const { chords } = await load(undefined);
    const firsts = Object.values(chords).map(([first]) => first);
    expect(firsts.some(({ key, ctrl }) => key === "x" && ctrl)).toBe(false);
  });

  test("uses the chord the user set", async () => {
    /** The global config beats the default. */
    expect((await load(configText({ "pane.toggle": "ctrl+q" }))).chords["pane.toggle"]).toEqual([pressed("q", "ctrl")]);
  });

  test("uses every default when the config is not valid JSON", async () => {
    /** A broken file leaves the pane's keys working. */
    expect(Object.keys((await load("{ not json")).chords)).toHaveLength(6);
  });

  test("tells the user once that the config is not valid JSON", async () => {
    /** The user learns why their chords are not in use. */
    const { told } = await load("{ not json");
    expect(told).toEqual([expect.stringMatching(/not valid JSON/)]);
  });

  test("names an action it does not know", async () => {
    /** A misspelled action name is shown to the user. */
    expect((await load(configText({ "pane.togle": "ctrl+q" }))).told).toEqual([expect.stringMatching(/pane\.togle/)]);
  });

  test("names a chord it cannot read", async () => {
    /** A misspelled chord is shown to the user. */
    expect((await load(configText({ "pane.toggle": "ctl+h" }))).told).toEqual([expect.stringMatching(/ctl\+h/)]);
  });

  test("accepts a sequence that ends in a letter", async () => {
    /** Claude Code reports such a sequence to a mod. */
    const { chords } = await load(configText({ "pane.toggle": "ctrl+x h" }));
    expect(chords["pane.toggle"]).toEqual([pressed("x", "ctrl"), pressed("h")]);
  });

  test("reads the config again at the next load", async () => {
    /** An edit takes effect the next time the mod loads. */
    await load(configText({ "pane.start": "g" }));
    expect((await load(configText({ "pane.start": "z" }))).chords["pane.start"]).toEqual([pressed("z")]);
  });

  for (const key of ["4", "/"]) {
    test(`accepts ${key} for an in-pane action`, async () => {
      /** A pane button can have a digit or a punctuation mark as its key. */
      expect((await load(configText({ "pane.start": key }))).chords["pane.start"]).toEqual([pressed(key)]);
    });
  }
});

describe("chords Claude Code can't give a mod", () => {
  const refused: [action: "pane.toggle" | "pane.focus" | "pane.start", chord: string, why: string][] = [
    ["pane.toggle", "cmd+h", "no mod hears cmd"],
    ["pane.toggle", "ctrl+c", "no mod hears ctrl+c"],
    ["pane.toggle", "ctrl+d", "no mod hears ctrl+d"],
    ["pane.toggle", "ctrl+z", "no mod hears ctrl+z"],
    ["pane.toggle", "ctrl+x enter", "only a sequence ending in a letter is reported"],
    ["pane.toggle", "h", "the user could not type an h"],
    ["pane.focus", "shift+h", "the user could not type a capital H"],
    ["pane.start", "ctrl+s", "a pane button takes no modifier"],
    ["pane.start", "g s", "a pane button takes no sequence"],
    ["pane.start", "space", "a pane button takes no named key"],
  ];
  for (const [action, chord, why] of refused) {
    test(`leaves ${action} off on ${chord}`, async () => {
      /** A chord that can't work here is never bound. */
      expect((await load(configText({ [action]: chord }))).chords[action], why).toBeUndefined();
    });

    test(`tells the user about ${action} on ${chord}`, async () => {
      /** The user learns at load which chord won't work. */
      const { told } = await load(configText({ [action]: chord }));
      expect(told).toEqual([expect.stringContaining(chord)]);
    });
  }
});

// ---------------------------------------------------------------------------
// Claude Code's prompt, pane and toasts, as a mod reaches them
// ---------------------------------------------------------------------------

/** Claude Code as far as the keys need it. It refuses a pane the keyboard while the prompt holds text. */
class FakeClaude {
  /** The harness pane, or `undefined` while it is closed. */
  pane: { isPlaced: boolean; isFocused: boolean } | undefined;
  draft = "";
  /** When set, no pane ever gets the keyboard. */
  keepsKeyboard = false;
  readonly toasts: string[] = [];
  /** The controls the mod moved focus to, in order. */
  readonly focusedControls: string[] = [];

  readonly $ = {
    ui: {
      open: async ({ id, focus }: { id: string; focus?: true }) => {
        expect(id).toBe(PANE_ID);
        const granted = focus === true && this.draft === "" && !this.keepsKeyboard;
        this.pane = { isPlaced: true, isFocused: granted || (this.pane?.isFocused ?? false) };
        return { isPlaced: true };
      },
      close: async () => {
        this.pane = undefined;
      },
      panes: async () =>
        this.pane === undefined ? [] : [{ id: PANE_ID, title: "Harness", isShown: this.pane.isPlaced, ...this.pane }],
      focus: async ({ key }: { key: string }) => {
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
  } as unknown as EngineInterface;
}

describe("toggling the pane", () => {
  test("opens a closed pane", async () => {
    /** The user reaches the pane without typing a command. */
    const claude = new FakeClaude();
    await togglePane(claude.$);
    expect(claude.pane?.isPlaced).toBe(true);
  });

  test("closes an open pane", async () => {
    /** The same chord puts the pane away. */
    const claude = new FakeClaude();
    claude.pane = { isPlaced: true, isFocused: false };
    await togglePane(claude.$);
    expect(claude.pane).toBeUndefined();
  });

  test("shows a pane that is open but was never drawn", async () => {
    /** A pane the user can't see is not closed behind their back. */
    const claude = new FakeClaude();
    claude.pane = { isPlaced: false, isFocused: false };
    await togglePane(claude.$);
    expect(claude.pane?.isPlaced).toBe(true);
  });
});

describe("focusing the pane", () => {
  test("opens a closed pane with the keyboard", async () => {
    /** One chord is enough to open the pane and use it. */
    const claude = new FakeClaude();
    await focusPane(claude.$);
    expect(claude.pane?.isFocused).toBe(true);
  });

  test("gives an open pane the keyboard", async () => {
    /** The pane a run opened can be used at once. */
    const claude = new FakeClaude();
    claude.pane = { isPlaced: true, isFocused: false };
    await focusPane(claude.$);
    expect(claude.pane?.isFocused).toBe(true);
  });

  test("gives the pane the keyboard while the prompt holds text", async () => {
    /** A half-written prompt does not stop the user from reaching the pane. */
    const claude = new FakeClaude();
    claude.draft = "fix the login";
    await focusPane(claude.$);
    expect(claude.pane?.isFocused).toBe(true);
  });

  test("puts the prompt's text back", async () => {
    /** The user loses nothing they typed. */
    const claude = new FakeClaude();
    claude.draft = "fix the login";
    await focusPane(claude.$);
    expect(claude.draft).toBe("fix the login");
  });

  test("puts the text back when the pane is refused the keyboard", async () => {
    /** A failed attempt costs the user nothing either. */
    const claude = new FakeClaude();
    claude.draft = "fix the login";
    claude.keepsKeyboard = true;
    await focusPane(claude.$);
    expect(claude.draft).toBe("fix the login");
  });

  test("tells the user when the pane is refused the keyboard", async () => {
    /** The user knows their keys still go to the prompt. */
    const claude = new FakeClaude();
    claude.keepsKeyboard = true;
    await focusPane(claude.$);
    expect(claude.toasts).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

const TOGGLE: Chord = [pressed("h", "alt")];
const FOCUS: Chord = [pressed("j", "alt")];

type Key = Pick<UiKeyInput, "key" | "ctrl" | "shift" | "meta" | "action">;

interface Keyboard {
  readonly claude: FakeClaude;
  readonly control: PaneControl;
  /** Every key Claude Code got to act on, as it got it. */
  readonly passed: UiKeyInput[];
  /** Press a key in the prompt. */
  prompt(key: Key): Promise<void>;
  /** Press a key in the pane. */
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
    /** The toggle chord works while the user is typing. */
    const keys = keyboard();
    await keys.prompt({ key: "h", meta: true });
    expect(keys.claude.pane).toBeDefined();
  });

  test("toggle closes the pane from inside it", async () => {
    /** The user can put the pane away without leaving it first. */
    const keys = keyboard();
    keys.claude.pane = { isPlaced: true, isFocused: true };
    await keys.pane({ key: "h", meta: true });
    expect(keys.claude.pane).toBeUndefined();
  });

  test("focus gives the pane the keyboard", async () => {
    /** The focus chord works while the user is typing. */
    const keys = keyboard();
    await keys.prompt({ key: "j", meta: true });
    expect(keys.claude.pane?.isFocused).toBe(true);
  });

  test("a chord that ran is not passed on", async () => {
    /** The key types nothing into the prompt as well. */
    const keys = keyboard();
    await keys.prompt({ key: "h", meta: true });
    expect(keys.passed).toEqual([]);
  });

  test("a sequence runs its action", async () => {
    /** Claude Code reports a whole sequence as one key. */
    const keys = keyboard({ "pane.toggle": [pressed("x", "ctrl"), pressed("h")] });
    await keys.prompt({ key: "ctrl+x h" });
    expect(keys.claude.pane).toBeDefined();
  });

  test("a chord on the enter key runs its action", async () => {
    /** Claude Code calls the enter key `return`. */
    const keys = keyboard({ "pane.toggle": [pressed("enter", "alt")] });
    await keys.prompt({ key: "return", meta: true });
    expect(keys.claude.pane).toBeDefined();
  });

  for (const key of [{ key: "h" }, { key: "h", meta: true, ctrl: true }, { key: "h", meta: true, shift: true }] as const) {
    test(`${JSON.stringify(key)} is passed on and not taken for alt+h`, async () => {
      /** Only the exact modifiers run the action. */
      const keys = keyboard();
      await keys.prompt(key);
      expect(keys.passed).toHaveLength(1);
    });
  }

  test("an action that is off takes no key", async () => {
    /** Without a chord, the key is Claude Code's. */
    const keys = keyboard({});
    await keys.prompt({ key: "h", meta: true });
    expect(keys.passed).toHaveLength(1);
  });
});

describe("a chord Claude Code already binds", () => {
  const TAKEN: PaneControl["chords"] = { "pane.toggle": [pressed("t", "ctrl")] };
  const CTRL_T: Key = { key: "t", ctrl: true, action: "app:toggleTodos" };

  test("runs Claude Code's action", async () => {
    /** The harness takes no key Claude Code uses. */
    const keys = keyboard(TAKEN);
    await keys.prompt(CTRL_T);
    expect(keys.passed.map(({ action }) => action)).toEqual(["app:toggleTodos"]);
  });

  test("does not run the harness's action", async () => {
    /** One press never does two things. */
    const keys = keyboard(TAKEN);
    await keys.prompt(CTRL_T);
    expect(keys.claude.pane).toBeUndefined();
  });

  test("is named to the user with the action that owns it", async () => {
    /** The user learns why nothing happened and what to change. */
    const keys = keyboard(TAKEN);
    await keys.prompt(CTRL_T);
    expect(keys.claude.toasts).toEqual([expect.stringMatching(/(?=.*ctrl\+t)(?=.*app:toggleTodos)/)]);
  });

  test("is named only the first time", async () => {
    /** Claude Code's own key does not show a toast at every press. */
    const keys = keyboard(TAKEN);
    await keys.prompt(CTRL_T);
    await keys.prompt(CTRL_T);
    expect(keys.claude.toasts).toHaveLength(1);
  });
});

describe("moving in the pane", () => {
  test("down moves to the next control", async () => {
    /** The arrows reach every control instead of scrolling. */
    const keys = keyboard();
    await keys.pane({ key: "down", action: "pane:scrollDown" });
    expect(keys.passed.map(({ action }) => action)).toEqual(["abovePrompt:next"]);
  });

  test("up moves to the previous control", async () => {
    /** The arrows go both ways. */
    const keys = keyboard();
    await keys.pane({ key: "up", action: "pane:scrollUp" });
    expect(keys.passed.map(({ action }) => action)).toEqual(["abovePrompt:previous"]);
  });

  test("the arrows keep their meaning in the prompt", async () => {
    /** Up and down still walk the prompt's history. */
    const keys = keyboard();
    await keys.prompt({ key: "up", action: "history:previous" });
    expect(keys.passed.map(({ action }) => action)).toEqual(["history:previous"]);
  });

  for (const [field, button] of [["answer", "send-answer"], ["input:ticket", "start"]] as const) {
    test(`escape in ${field} moves to ${button}`, async () => {
      /** Leaving a text field makes the in-pane keys work again. */
      const keys = keyboard();
      keys.control.focused = field;
      await keys.pane({ key: "escape" });
      expect(keys.claude.focusedControls).toEqual([button]);
    });
  }

  test("escape in a text field does not leave the pane", async () => {
    /** The first escape only leaves the field. */
    const keys = keyboard();
    keys.control.focused = "answer";
    await keys.pane({ key: "escape" });
    expect(keys.passed).toEqual([]);
  });

  test("escape on a button is passed on", async () => {
    /** The second escape returns the keyboard to the prompt. */
    const keys = keyboard();
    keys.control.focused = "send-answer";
    await keys.pane({ key: "escape" });
    expect(keys.passed).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The keys in a session
// ---------------------------------------------------------------------------

type Held = Map<string, { value: unknown; version: number }>;

/** Put a session beneath the mod, with a config and perhaps a run from an earlier session. Gives every toast. */
async function session($: Engine, on: On, text: string, run?: object): Promise<readonly string[]> {
  const toasts: string[] = [];
  const store: Held = new Map();
  const state: Held = new Map();
  if (run !== undefined) store.set(`folder:${PROJECT}`, { value: run, version: 1 });

  on("clock.now", () => ({ value: 0 }));
  on("clock.every", (_, __, next) => new Promise((resolve) => next.signal.addEventListener("abort", () => resolve({ value: undefined } as never))));
  on("tool.call", { tool: PING }, () => ({ result: {} }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => ({ value: { tool: `mcp__harness__${e.name}` } }));
  on("ui.toast", (_, e) => {
    toasts.push(e.text ?? "");
    return { value: undefined };
  });
  on("env.get", (_, e) => ({ value: e.name === "HOME" ? "/home/user" : undefined }));
  on("fs.read", (_, e) => (e.path === CONFIG ? { value: text } : { deny: "ENOENT" }));
  on("store.get", (_, e) => ({ value: store.get(e.key)?.value }));
  on("state.get", (_, e) => ({ value: state.get(e.key) ?? { value: undefined, version: 0 } }));
  on("state.set", (_, e) => {
    const version = (state.get(e.key)?.version ?? 0) + 1;
    state.set(e.key, { value: JSON.parse(JSON.stringify(e.value)), version });
    return { value: { isSet: true, version } };
  });

  await $.session.start({ cwd: PROJECT, surface: "terminal", isInteractive: true });
  await settle($);
  return toasts;
}

async function settle($: Engine): Promise<void> {
  for (let i = 0; i < 40; i += 1) await $.tool.call({ tool: PING });
}

/** A run from an earlier session, halted on a question or ended. */
function storedRun(status: "halted" | "ended"): object {
  const station = { skill: "build-it", runner: "claude", model: "opus", next: {} };
  return {
    id: "run-1",
    machine: { name: "quick", start: "build", defaultVisitLimit: 1, stations: { build: station }, inputs: {}, validators: {} },
    inputs: {},
    status,
    current: "build",
    enteredAt: 0,
    stations: { build: status === "halted" ? "halt" : "pass" },
    visits: {},
    haltedOn: [],
    answers: {},
    question: status === "halted" ? "Keep it?" : undefined,
    denied: {},
  };
}

function mountPane($: Engine) {
  return $.ui.mount({
    plugin: "harness",
    component: "Pane",
    requestId: PANE_ID,
    surface: "terminal",
    props: {
      title: "Harness",
      isFocused: true,
      bodyColumns: 60,
      placement: "dock",
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  });
}

type Pane = Awaited<ReturnType<typeof mountPane>>;

/** A property of a control the pane draws. A missing control fails the test rather than erroring. */
async function prop(pane: Pane, key: string, name: "hotkey" | "autoFocus"): Promise<unknown> {
  const control = await pane.find({ key });
  expect(control).toBeDefined();
  return control?.props[name];
}

/** The pane on a state machine's start form. */
async function startForm($: Engine, machine: string): Promise<Pane> {
  const pane = await mountPane($);
  await pane.press({ key: `machine:${machine}` });
  await settle($);
  return pane;
}

describe("the keys in a session", () => {
  test("a problem in the keybindings is a toast when the session starts", async ($, on) => {
    /** The user hears about a mistake without opening the pane. */
    const toasts = await session($, on, configText({ "pane.togle": "ctrl+q" }));
    expect(toasts).toEqual([expect.stringMatching(/pane\.togle/)]);
  });

  test("the start button has the key the user set", async ($, on) => {
    /** A key from the config presses the button. */
    await session($, on, configText({ "pane.start": "g" }));
    expect(await prop(await startForm($, "ticketed"), "start", "hotkey")).toBe("g");
  });

  test("the start button has its default key", async ($, on) => {
    /** The button has a key without any configuration. */
    await session($, on, configText());
    expect(await prop(await startForm($, "ticketed"), "start", "hotkey")).toBe("s");
  });

  test("the back button has its default key", async ($, on) => {
    /** The button has a key without any configuration. */
    await session($, on, configText());
    expect(await prop(await startForm($, "ticketed"), "back", "hotkey")).toBe("b");
  });

  test("the send button has its default key", async ($, on) => {
    /** The button has a key without any configuration. */
    await session($, on, configText(), storedRun("halted"));
    expect(await prop(await mountPane($), "send-answer", "hotkey")).toBe("a");
  });

  test("the new run button has its default key", async ($, on) => {
    /** The button has a key without any configuration. */
    await session($, on, configText(), storedRun("ended"));
    expect(await prop(await mountPane($), "new-run", "hotkey")).toBe("n");
  });
});

describe("the control that has focus first", () => {
  test("is the first state machine in the list", async ($, on) => {
    /** Enter works as soon as the pane has the keyboard. */
    await session($, on, configText());
    expect(await prop(await mountPane($), "machine:quick", "autoFocus")).toBe(true);
  });

  test("is the first field of a start form", async ($, on) => {
    /** The user can type the first input at once. */
    await session($, on, configText());
    expect(await prop(await startForm($, "ticketed"), "input:ticket", "autoFocus")).toBe(true);
  });

  test("is the start button of a form with no fields", async ($, on) => {
    /** A state machine without inputs starts with one Enter. */
    await session($, on, configText());
    expect(await prop(await startForm($, "quick"), "start", "autoFocus")).toBe(true);
  });

  test("is the answer field of a halted run", async ($, on) => {
    /** The user can type the answer at once. */
    await session($, on, configText(), storedRun("halted"));
    expect(await prop(await mountPane($), "answer", "autoFocus")).toBe(true);
  });

  test("is the new run button of an ended run", async ($, on) => {
    /** A new run is one Enter away. */
    await session($, on, configText(), storedRun("ended"));
    expect(await prop(await mountPane($), "new-run", "autoFocus")).toBe(true);
  });
});

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { readKeybindings } from "../engine/config.ts";
import type { ConfigProblem } from "../engine/config.ts";
import { MissingFileError } from "../host/host.ts";
import type { Host } from "../host/host.ts";
import { parseChord, resolveKeybindings } from "../host/keybindings.ts";
import type { Action, KeyPress, ResolvedKeybindings } from "../host/keybindings.ts";

// ---------------------------------------------------------------------------
// Fakes. State lives in values each test builds (PCR-0002).
// ---------------------------------------------------------------------------

const CONFIG = "/home/user/.config/harness/config.json";

/** A host that holds files and environment variables and nothing else. */
function hostWith(files: Record<string, string>, env: Record<string, string> = {}): Host {
  return {
    readTextFile: async (path: string) => {
      const text = files[path];
      if (text === undefined) throw new MissingFileError(path);
      return text;
    },
    environmentVariable: async (name: string) => env[name],
    homeFolder: async () => "/home/user",
  } as Partial<Host> as Host;
}

/** A valid global config, with the given sections laid over it. */
function configText(changes: Record<string, unknown> = {}): string {
  return JSON.stringify({
    runners: { claude: {} },
    stations: { build: { skill: "build-it", runner: "claude", model: "opus" } },
    stateMachines: { quick: { start: "build", defaultVisitLimit: 1, stations: { build: {} } } },
    ...changes,
  });
}

async function keybindingsOf(host: Host): Promise<Readonly<Record<string, string>>> {
  const result = await readKeybindings(host);
  assert.ok(result.ok, "expected the keybindings, got problems");
  return result.keybindings;
}

async function problemsOf(host: Host): Promise<readonly ConfigProblem[]> {
  const result = await readKeybindings(host);
  assert.ok(!result.ok, "expected problems, got keybindings");
  return result.problems;
}

/** One key press, with no modifier held unless it is named. */
function press(key: string, ...held: ("ctrl" | "alt" | "shift" | "cmd")[]): KeyPress {
  return {
    key,
    ctrl: held.includes("ctrl"),
    alt: held.includes("alt"),
    shift: held.includes("shift"),
    cmd: held.includes("cmd"),
  };
}

/** Made-up defaults, so no test depends on a host's real ones. */
const DEFAULTS: Readonly<Record<Action, string>> = {
  "pane.toggle": "alt+1",
  "pane.focus": "alt+2",
  "pane.newRun": "3",
  "pane.back": "4",
  "pane.start": "5",
  "pane.sendAnswer": "6",
};

/** Resolve what the user set, on a host that can bind everything. */
function resolve(keybindings: Record<string, string>): ResolvedKeybindings {
  return resolveKeybindings({ keybindings, defaults: DEFAULTS, refusal: () => undefined });
}

// ---------------------------------------------------------------------------
// Reading the section
// ---------------------------------------------------------------------------

describe("reading the keybindings section", () => {
  test("gives action names and chords as the user wrote them", async () => {
    /** The spelling reaches the host unchecked. */
    const host = hostWith({ [CONFIG]: configText({ keybindings: { "pane.toggle": "Ctrl+H", nonsense: "?" } }) });
    assert.deepEqual(await keybindingsOf(host), { "pane.toggle": "Ctrl+H", nonsense: "?" });
  });

  test("gives none when the config sets none", async () => {
    /** A config without the section is complete. */
    assert.deepEqual(await keybindingsOf(hostWith({ [CONFIG]: configText() })), {});
  });

  test("gives none when there is no global config", async () => {
    /** A user without a config gets every default. */
    assert.deepEqual(await keybindingsOf(hostWith({})), {});
  });

  test("reads the file HARNESS_CONFIG names", async () => {
    /** The section comes from the same file as every other setting. */
    const text = configText({ keybindings: { "pane.start": "g" } });
    const host = hostWith({ "/elsewhere/harness.json": text }, { HARNESS_CONFIG: "/elsewhere/harness.json" });
    assert.deepEqual(await keybindingsOf(host), { "pane.start": "g" });
  });

  test("reports a config that is not JSON", async () => {
    /** A typo in the file is named, not thrown. */
    const problems = await problemsOf(hostWith({ [CONFIG]: "{ not json" }));
    assert.deepEqual(problems.map(({ kind }) => kind), ["invalid-json"]);
  });

  test("reports a chord that is not text", async () => {
    /** The section's shape is checked before the host sees it. */
    const problems = await problemsOf(hostWith({ [CONFIG]: configText({ keybindings: { "pane.toggle": 7 } }) }));
    assert.deepEqual(problems.map(({ pointer }) => pointer), ["/keybindings/pane.toggle"]);
  });

  test("reports a file that cannot be read", async () => {
    /** A file that exists but can't be opened is a problem, unlike a missing one. */
    const host = { ...hostWith({}), readTextFile: async () => Promise.reject(new Error("EACCES")) } as Host;
    assert.deepEqual((await problemsOf(host)).map(({ kind }) => kind), ["unreadable-file"]);
  });
});

// ---------------------------------------------------------------------------
// Spelling chords
// ---------------------------------------------------------------------------

describe("reading a chord", () => {
  const spelled: [string, readonly KeyPress[]][] = [
    ["h", [press("h")]],
    ["7", [press("7")]],
    ["/", [press("/")]],
    ["-", [press("-")]],
    ["ctrl+h", [press("h", "ctrl")]],
    ["alt+h", [press("h", "alt")]],
    ["shift+h", [press("h", "shift")]],
    ["cmd+h", [press("h", "cmd")]],
    ["ctrl+alt+h", [press("h", "ctrl", "alt")]],
    ["alt+ctrl+h", [press("h", "ctrl", "alt")]],
    ["ctrl+x h", [press("x", "ctrl"), press("h")]],
  ];
  for (const [text, chord] of spelled) {
    test(`reads "${text}"`, () => {
      /** Modifiers may come in any order, and a space separates the presses of a sequence. */
      assert.deepEqual(parseChord(text), chord);
    });
  }

  const named = [
    "enter", "escape", "tab", "space", "backspace", "delete",
    "up", "down", "left", "right", "pageup", "pagedown", "home", "end",
  ];
  for (const name of named) {
    test(`reads the key named "${name}"`, () => {
      /** Keys that type no character have a name. */
      assert.deepEqual(parseChord(`ctrl+${name}`), [press(name, "ctrl")]);
    });
  }

  const misspelled: [string, string][] = [
    ["", "empty text"],
    [" ", "only a space"],
    ["Ctrl+h", "a capital in a modifier"],
    ["ctrl+H", "a capital letter"],
    ["option+h", "an alias of a modifier"],
    ["control+h", "a long modifier name"],
    ["ctl+h", "a misspelled modifier"],
    ["ctrl", "a modifier with no key"],
    ["ctrl+", "a modifier followed by nothing"],
    ["+h", "a key with nothing before the plus"],
    ["ctrl++", "the plus key"],
    ["+", "the plus key alone"],
    ["ctrl+ctrl+h", "a modifier named twice"],
    ["h+ctrl", "a modifier after the key"],
    ["ctrl+ h", "a space after the plus"],
    ["ctrl+x  h", "two spaces in a sequence"],
    [" ctrl+h", "a space before the chord"],
    ["esc", "an alias of a key"],
    ["hh", "two letters"],
    ["<C-h>", "another program's spelling"],
  ];
  for (const [text, what] of misspelled) {
    test(`refuses ${what}`, () => {
      /** Every key has one name, so anything else is not a chord (ADR-0031). */
      assert.equal(parseChord(text), undefined);
    });
  }
});

// ---------------------------------------------------------------------------
// Settling which chord runs each action
// ---------------------------------------------------------------------------

describe("settling the chords", () => {
  test("gives every action its default when the user set none", () => {
    /** An unconfigured user can use every action. */
    assert.deepEqual(resolve({}).chords, {
      "pane.toggle": [press("1", "alt")],
      "pane.focus": [press("2", "alt")],
      "pane.newRun": [press("3")],
      "pane.back": [press("4")],
      "pane.start": [press("5")],
      "pane.sendAnswer": [press("6")],
    });
  });

  test("reports nothing when the user set none", () => {
    /** The defaults alone never bother the user. */
    assert.deepEqual(resolve({}).problems, []);
  });

  test("puts the user's chord in place of the default", () => {
    /** What the user set wins for that action. */
    assert.deepEqual(resolve({ "pane.toggle": "ctrl+q" }).chords["pane.toggle"], [press("q", "ctrl")]);
  });

  test("leaves the other actions on their defaults", () => {
    /** Setting one chord changes no other. */
    assert.deepEqual(resolve({ "pane.toggle": "ctrl+q" }).chords["pane.focus"], [press("2", "alt")]);
  });

  test("lets two actions trade their defaults", () => {
    /** A default that was replaced no longer holds its chord. */
    assert.deepEqual(resolve({ "pane.toggle": "alt+2", "pane.focus": "alt+1" }).problems, []);
  });
});

describe("a chord that is not one", () => {
  test("leaves its action off instead of on its default", () => {
    /** The user sees that the chord is wrong, rather than another key working. */
    assert.equal(resolve({ "pane.toggle": "option+h" }).chords["pane.toggle"], undefined);
  });

  test("is reported as invalid", () => {
    /** The problem's kind says what went wrong. */
    assert.deepEqual(resolve({ "pane.toggle": "option+h" }).problems.map(({ kind }) => kind), ["invalid-chord"]);
  });

  test("is named with its action", () => {
    /** The user can find the line to fix. */
    assert.match(resolve({ "pane.toggle": "option+h" }).problems[0]?.message ?? "", /(?=.*pane\.toggle)(?=.*option\+h)/);
  });
});

describe("an action name nobody knows", () => {
  test("is reported as unknown", () => {
    /** A misspelled name does not fail silently. */
    assert.deepEqual(resolve({ "pane.togle": "ctrl+q" }).problems.map(({ kind }) => kind), ["unknown-action"]);
  });

  test("is named in its problem", () => {
    /** The user can find the line to fix. */
    assert.match(resolve({ "pane.togle": "ctrl+q" }).problems[0]?.message ?? "", /pane\.togle/);
  });

  test("gets no chord", () => {
    /** The name is ignored. */
    assert.equal(Object.hasOwn(resolve({ "pane.togle": "ctrl+q" }).chords, "pane.togle"), false);
  });

  test("turns no default off by using its chord", () => {
    /** An ignored line has no effect on the others. */
    assert.deepEqual(resolve({ "pane.togle": "alt+1" }).chords["pane.toggle"], [press("1", "alt")]);
  });

  test("is unknown even when every object has a property with that name", () => {
    /** The names are the harness's own list, not whatever JavaScript finds. */
    assert.deepEqual(resolve({ toString: "ctrl+q" }).problems.map(({ kind }) => kind), ["unknown-action"]);
  });
});

describe("a chord the host refuses", () => {
  /** Resolve on a host that refuses every chord with cmd. */
  function onHostWithoutCmd(keybindings: Record<string, string>): ResolvedKeybindings {
    return resolveKeybindings({
      keybindings,
      defaults: DEFAULTS,
      refusal: (action, chord) => (chord.some(({ cmd }) => cmd) ? `${action} cannot use cmd here` : undefined),
    });
  }

  test("leaves its action off", () => {
    /** A chord that can never work is not bound. */
    assert.equal(onHostWithoutCmd({ "pane.toggle": "cmd+h" }).chords["pane.toggle"], undefined);
  });

  test("is reported as refused", () => {
    /** The problem's kind says the host is the reason. */
    assert.deepEqual(onHostWithoutCmd({ "pane.toggle": "cmd+h" }).problems.map(({ kind }) => kind), ["refused-chord"]);
  });

  test("is explained in the host's words", () => {
    /** Only the host knows why it can't bind the chord. */
    const [problem] = onHostWithoutCmd({ "pane.toggle": "cmd+h" }).problems;
    assert.match(problem?.message ?? "", /pane\.toggle cannot use cmd here/);
  });
});

describe("two actions on one chord", () => {
  test("turns the default off when the user's chord takes it", () => {
    /** What the user set beats another action's default. */
    assert.equal(resolve({ "pane.toggle": "alt+2" }).chords["pane.focus"], undefined);
  });

  test("keeps the user's chord when it takes a default", () => {
    /** The action the user set stays on. */
    assert.deepEqual(resolve({ "pane.toggle": "alt+2" }).chords["pane.toggle"], [press("2", "alt")]);
  });

  test("names both actions when the user's chord takes a default", () => {
    /** The user learns why another action stopped working. */
    const [problem] = resolve({ "pane.toggle": "alt+2" }).problems;
    assert.match(problem?.message ?? "", /(?=.*pane\.toggle)(?=.*pane\.focus)(?=.*alt\+2)/);
  });

  for (const action of ["pane.start", "pane.sendAnswer"] as const) {
    test(`turns ${action} off when the user gave both the same chord`, () => {
      /** Neither wins, even on screens that never show together. */
      assert.equal(resolve({ "pane.start": "g", "pane.sendAnswer": "g" }).chords[action], undefined);
    });
  }

  test("reports one problem for both", () => {
    /** One mistake gives one message. */
    const { problems } = resolve({ "pane.start": "g", "pane.sendAnswer": "g" });
    assert.deepEqual(problems.map(({ kind }) => kind), ["shared-chord"]);
  });

  test("names both actions and the chord", () => {
    /** The user can find both lines. */
    const [problem] = resolve({ "pane.start": "g", "pane.sendAnswer": "g" }).problems;
    assert.match(problem?.message ?? "", /(?=.*pane\.start)(?=.*pane\.sendAnswer)(?=.*\bg\b)/);
  });

  test("sees through a different order of modifiers", () => {
    /** The same keys are the same chord, however they are written. */
    const { problems } = resolve({ "pane.toggle": "ctrl+alt+g", "pane.focus": "alt+ctrl+g" });
    assert.deepEqual(problems.map(({ kind }) => kind), ["shared-chord"]);
  });
});

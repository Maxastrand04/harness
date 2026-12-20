import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { formatChord, parseChord, resolveKeybindings } from "../host/keybindings.ts";
import type { Action, KeyPress, ResolvedKeybindings } from "../host/keybindings.ts";

// ---------------------------------------------------------------------------
// Helpers. State lives in values each test builds (PCR-0002).
// ---------------------------------------------------------------------------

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
      assert.deepEqual(parseChord(text), chord);
    });
  }

  const named = [
    "enter", "escape", "tab", "space", "backspace", "delete",
    "up", "down", "left", "right", "pageup", "pagedown", "home", "end",
  ];
  for (const name of named) {
    test(`reads the key named "${name}"`, () => {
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
    ["é", "a non-ASCII character"],
  ];
  for (const [text, what] of misspelled) {
    test(`refuses ${what}`, () => {
      assert.equal(parseChord(text), undefined);
    });
  }
});

describe("writing a chord", () => {
  test("writes a plain key as itself", () => {
    assert.equal(formatChord([press("h")]), "h");
  });

  test("writes modifiers in canonical order", () => {
    assert.equal(formatChord([press("h", "cmd", "shift", "alt", "ctrl")]), "ctrl+alt+shift+cmd+h");
  });

  test("separates a sequence with spaces", () => {
    assert.equal(formatChord([press("x", "ctrl"), press("h")]), "ctrl+x h");
  });
});

// ---------------------------------------------------------------------------
// Settling which chord runs each action
// ---------------------------------------------------------------------------

describe("settling the chords", () => {
  test("gives every action its default when the user set none", () => {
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
    assert.deepEqual(resolve({}).problems, []);
  });

  test("puts the user's chord in place of the default", () => {
    assert.deepEqual(resolve({ "pane.toggle": "ctrl+q" }).chords["pane.toggle"], [press("q", "ctrl")]);
  });

  test("leaves the other actions on their defaults", () => {
    assert.deepEqual(resolve({ "pane.toggle": "ctrl+q" }).chords["pane.focus"], [press("2", "alt")]);
  });

  test("lets two actions trade their defaults", () => {
    assert.deepEqual(resolve({ "pane.toggle": "alt+2", "pane.focus": "alt+1" }).problems, []);
  });
});

describe("a chord that is not one", () => {
  test("leaves its action off instead of on its default", () => {
    assert.equal(resolve({ "pane.toggle": "option+h" }).chords["pane.toggle"], undefined);
  });

  test("is reported as invalid", () => {
    assert.deepEqual(resolve({ "pane.toggle": "option+h" }).problems.map(({ kind }) => kind), ["invalid-chord"]);
  });

  test("is named with its action", () => {
    assert.match(resolve({ "pane.toggle": "option+h" }).problems[0]?.message ?? "", /(?=.*pane\.toggle)(?=.*option\+h)/);
  });
});

describe("an action name nobody knows", () => {
  test("is reported as unknown", () => {
    assert.deepEqual(resolve({ "pane.togle": "ctrl+q" }).problems.map(({ kind }) => kind), ["unknown-action"]);
  });

  test("is named in its problem", () => {
    assert.match(resolve({ "pane.togle": "ctrl+q" }).problems[0]?.message ?? "", /pane\.togle/);
  });

  test("gets no chord", () => {
    assert.equal(Object.hasOwn(resolve({ "pane.togle": "ctrl+q" }).chords, "pane.togle"), false);
  });

  test("turns no default off by using its chord", () => {
    assert.deepEqual(resolve({ "pane.togle": "alt+1" }).chords["pane.toggle"], [press("1", "alt")]);
  });

  test("is unknown even when every object has a property with that name", () => {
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
    assert.equal(onHostWithoutCmd({ "pane.toggle": "cmd+h" }).chords["pane.toggle"], undefined);
  });

  test("is reported as refused", () => {
    assert.deepEqual(onHostWithoutCmd({ "pane.toggle": "cmd+h" }).problems.map(({ kind }) => kind), ["refused-chord"]);
  });

  test("is explained in the host's words", () => {
    const [problem] = onHostWithoutCmd({ "pane.toggle": "cmd+h" }).problems;
    assert.match(problem?.message ?? "", /pane\.toggle cannot use cmd here/);
  });
});

describe("two actions on one chord", () => {
  test("turns the default off when the user's chord takes it", () => {
    assert.equal(resolve({ "pane.toggle": "alt+2" }).chords["pane.focus"], undefined);
  });

  test("keeps the user's chord when it takes a default", () => {
    assert.deepEqual(resolve({ "pane.toggle": "alt+2" }).chords["pane.toggle"], [press("2", "alt")]);
  });

  test("names both actions when the user's chord takes a default", () => {
    const [problem] = resolve({ "pane.toggle": "alt+2" }).problems;
    assert.match(problem?.message ?? "", /(?=.*pane\.toggle)(?=.*pane\.focus)(?=.*alt\+2)/);
  });

  for (const action of ["pane.start", "pane.sendAnswer"] as const) {
    test(`turns ${action} off when the user gave both the same chord`, () => {
      assert.equal(resolve({ "pane.start": "g", "pane.sendAnswer": "g" }).chords[action], undefined);
    });
  }

  test("reports one problem for both", () => {
    const { problems } = resolve({ "pane.start": "g", "pane.sendAnswer": "g" });
    assert.deepEqual(problems.map(({ kind }) => kind), ["shared-chord"]);
  });

  test("names both actions and the chord", () => {
    const [problem] = resolve({ "pane.start": "g", "pane.sendAnswer": "g" }).problems;
    assert.match(problem?.message ?? "", /(?=.*pane\.start)(?=.*pane\.sendAnswer)(?=.*\bg\b)/);
  });

  test("sees through a different order of modifiers", () => {
    const { problems } = resolve({ "pane.toggle": "ctrl+alt+g", "pane.focus": "alt+ctrl+g" });
    assert.deepEqual(problems.map(({ kind }) => kind), ["shared-chord"]);
  });

  test("turns both off when two defaults share a chord", () => {
    const result = resolveKeybindings({
      keybindings: {},
      defaults: { ...DEFAULTS, "pane.focus": DEFAULTS["pane.toggle"] },
      refusal: () => undefined,
    });
    assert.deepEqual([result.chords["pane.toggle"], result.chords["pane.focus"]], [undefined, undefined]);
  });
});

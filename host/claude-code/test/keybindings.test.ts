import { describe, expect, test } from "claude-code/testing";
import { MissingFileError } from "../../errors/missing-file.ts";
import type { Host } from "../../host.ts";
import type { KeyPress } from "../../keybindings.ts";
import { loadKeybindings } from "../keybindings.ts";

const CONFIG = "/home/user/.config/harness/config.json";

/** A valid global config with the given keybindings. */
function configText(keybindings: Record<string, string> = {}): string {
  const station = { skill: "build-it", runner: "claude", model: "opus" };
  return JSON.stringify({
    runners: { claude: {} },
    stations: { build: station },
    stateMachines: {
      quick: { start: "build", defaultVisitLimit: 1, stations: { build: {} } },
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
    const { chords } = await load(undefined);
    expect(Object.keys(chords).sort()).toEqual(
      ["pane.back", "pane.focus", "pane.newRun", "pane.sendAnswer", "pane.start", "pane.toggle"],
    );
  });

  test("tells the user nothing without a global config", async () => {
    expect((await load(undefined)).told).toEqual([]);
  });

  test("toggles and focuses the pane with chords a plain terminal sends intact", async () => {
    const { chords } = await load(undefined);
    expect(chords["pane.toggle"]).toEqual([pressed("q", "ctrl")]);
    expect(chords["pane.focus"]).toEqual([pressed("f", "ctrl")]);
  });

  test("starts no default with ctrl+x", async () => {
    const { chords } = await load(undefined);
    const firsts = Object.values(chords).map(([first]) => first);
    expect(firsts.some(({ key, ctrl }) => key === "x" && ctrl)).toBe(false);
  });

  test("uses the chord the user set", async () => {
    expect((await load(configText({ "pane.toggle": "ctrl+g" }))).chords["pane.toggle"]).toEqual([pressed("g", "ctrl")]);
  });

  test("uses every default when the config is not valid JSON", async () => {
    expect(Object.keys((await load("{ not json")).chords)).toHaveLength(6);
  });

  test("tells the user once that the config is not valid JSON", async () => {
    const { told } = await load("{ not json");
    expect(told).toEqual([expect.stringMatching(/not valid JSON/)]);
  });

  test("names an action it does not know", async () => {
    expect((await load(configText({ "pane.togle": "ctrl+g" }))).told).toEqual([expect.stringMatching(/pane\.togle/)]);
  });

  test("names a chord it cannot read", async () => {
    expect((await load(configText({ "pane.toggle": "ctl+h" }))).told).toEqual([expect.stringMatching(/ctl\+h/)]);
  });

  test("accepts a sequence that ends in a letter", async () => {
    const { chords } = await load(configText({ "pane.toggle": "ctrl+x h" }));
    expect(chords["pane.toggle"]).toEqual([pressed("x", "ctrl"), pressed("h")]);
  });

  test("accepts ctrl+alt+c when another modifier is held with ctrl+c", async () => {
    const { chords } = await load(configText({ "pane.toggle": "ctrl+alt+c" }));
    expect(chords["pane.toggle"]).toEqual([pressed("c", "ctrl", "alt")]);
  });

  test("reads the config again at the next load", async () => {
    await load(configText({ "pane.start": "g" }));
    expect((await load(configText({ "pane.start": "z" }))).chords["pane.start"]).toEqual([pressed("z")]);
  });

  for (const key of ["4", "/"]) {
    test(`accepts ${key} for an in-pane action`, async () => {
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
    ["pane.toggle", "space", "the user could not type a space"],
    ["pane.focus", "backspace", "the user could not delete what they typed"],
    ["pane.start", "ctrl+s", "a pane button takes no modifier"],
    ["pane.start", "g s", "a pane button takes no sequence"],
    ["pane.start", "space", "a pane button takes no named key"],
  ];
  for (const [action, chord, why] of refused) {
    test(`leaves ${action} off on ${chord}`, async () => {
      expect((await load(configText({ [action]: chord }))).chords[action], why).toBeUndefined();
    });

    test(`tells the user about ${action} on ${chord}`, async () => {
      const { told } = await load(configText({ [action]: chord }));
      expect(told).toEqual([expect.stringContaining(chord)]);
    });
  }
});

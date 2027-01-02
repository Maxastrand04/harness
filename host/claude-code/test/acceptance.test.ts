import { describe, expect, test } from "claude-code/testing";
import type { Engine } from "claude-code/testing";
import type { EngineInterface, On, UiKeyInput } from "claude-code";
import { finish } from "../../process.ts";
import { claudeCodeHost } from "../host.ts";
import { handleKey } from "../keys.ts";
import { PANE_ID, PaneControl } from "../pane.tsx";
import { ProcessTable, THIS_PROCESS, THIS_START, answerRunPs, spawnedPs } from "./process-table.ts";

// ---------------------------------------------------------------------------
// The world beneath the mod. No command but `claude --version` exists in it,
// so no test starts a real session (PCR-0003).
// ---------------------------------------------------------------------------

const PROJECT = "/work/shop";
const WORKTREE = "/home/user/.harness/worktrees/shop/login";
const CONFIG = "/home/user/.config/harness/config.json";
const REPO_CONFIG = `${PROJECT}/.harness/config.json`;
const PING = "mcp__test__ping";

const CONFIGURED = JSON.stringify({
  runners: { claude: {} },
  stations: { build: { skill: "build-it", runner: "claude", model: "opus" } },
  stateMachines: {
    ticketed: {
      start: "build",
      defaultVisitLimit: 3,
      inputs: { ticket: { required: false } },
      stations: { build: {} },
    },
  },
});

interface World {
  readonly files: Map<string, string>;
  readonly store: Map<string, { value: unknown; version: number }>;
}

function world(on: On): World {
  const it: World = { files: new Map([[CONFIG, CONFIGURED]]), store: new Map() };
  const state = new Map<string, { value: unknown; version: number }>();
  const processes = new ProcessTable();
  const put = (held: World["store"], key: string, value: unknown): number => {
    const version = (held.get(key)?.version ?? 0) + 1;
    held.set(key, { value: JSON.parse(JSON.stringify(value)), version });
    return version;
  };
  answerRunPs(on, processes);

  on("clock.now", () => ({ value: 0 }));
  for (const timer of ["clock.sleep", "clock.after", "clock.every"] as const) {
    on(timer, async (_, e, next) => {
      if (e.ms > 0) await new Promise<void>((resolve) => next.signal.addEventListener("abort", () => resolve()));
      return { value: undefined };
    });
  }
  on("tool.call", { tool: PING }, () => ({ result: {} }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("command.run", () => ({ text: "Unknown command" }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => ({ value: { tool: `mcp__harness__${e.name}` } }));
  on("prompt.submit", (_, e) => ({ text: e.text }));
  on("ui.toast", () => ({ value: undefined }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("env.get", (_, e) => ({ value: e.name === "HOME" ? "/home/user" : undefined }));
  on("fs.read", (_, e) => {
    const text = it.files.get(e.path);
    return text === undefined ? { deny: "ENOENT" } : { value: text };
  });
  on("store.get", (_, e) => {
    const { value, version } = it.store.get(e.key) ?? { value: undefined, version: 0 };
    return e.isVersioned === true ? { value, version } : { value };
  });
  on("store.set", (_, e) => {
    const version = put(it.store, e.key, e.value);
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version } };
  });
  on("state.get", (_, e) => ({ value: state.get(e.key) ?? { value: undefined, version: 0 } }));
  on("state.set", (_, e) => ({ value: { isSet: true, version: put(state, e.key, e.value) } }));
  on("process.spawn", async function* (_, e) {
    const ps = spawnedPs(e, processes);
    if (ps !== undefined) return yield* ps;
    if (!e.argv.includes("claude") || !e.argv.includes("--version")) throw new Error("failed to start: ENOENT");
    yield { stream: "stdout", text: "2.1.0 (Claude Code)\n" };
    return { value: { code: 0, signal: null } };
  });
  return it;
}

async function settle($: Engine): Promise<void> {
  for (let i = 0; i < 40; i += 1) await $.tool.call({ tool: PING });
}

async function openSession($: Engine): Promise<void> {
  await $.session.start({ cwd: PROJECT, surface: "terminal", isInteractive: true });
  await settle($);
}

function mountPane($: Engine) {
  return $.ui.mount({
    plugin: "harness",
    component: "Pane",
    requestId: PANE_ID,
    surface: "terminal",
    props: {
      title: "Harness",
      isFocused: false,
      bodyColumns: 60,
      placement: "widget",
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  });
}

type Pane = Awaited<ReturnType<typeof mountPane>>;

async function shown(pane: Pane): Promise<string> {
  return (await pane.find({}))?.text ?? "";
}

/** The start form of a project with worktrees on. */
async function startForm($: Engine, on: On): Promise<{ it: World; pane: Pane }> {
  const it = world(on);
  it.files.set(REPO_CONFIG, '{ "worktrees": true }');
  await openSession($);
  const pane = await mountPane($);
  await pane.press({ key: "machine:ticketed" });
  await settle($);
  return { it, pane };
}

async function typeBranch($: Engine, pane: Pane, text: string): Promise<void> {
  expect(await pane.find({ key: "branch" })).toBeDefined();
  await pane.input({ key: "branch", text, kind: "change" });
  await settle($);
}

async function pressStart($: Engine, pane: Pane): Promise<void> {
  await pane.press({ key: "start" });
  await settle($);
}

// ---------------------------------------------------------------------------

describe("naming a branch for a start", () => {
  test("reaches the start from /run", async ($, on) => {
    /** With worktrees off the refusal names the branch, which shows it got there. */
    world(on);
    await openSession($);
    const { text } = await $.command.run({
      command: "run",
      args: "ticketed --branch login",
      origin: { kind: "composer" },
      presentation: { isFullscreen: false, columns: 80 },
    });
    expect(text).toMatch(/"login".*worktrees are off/);
  });

  test("reaches the start from the start tool", async ($, on) => {
    /** The main agent can name a branch too. */
    world(on);
    await openSession($);
    const answer = await $.tool.call({ tool: "mcp__harness__start", machine: "ticketed", branch: "login" });
    expect(JSON.stringify(answer)).toMatch(/login.*worktrees are off/);
  });

  test("reaches the start from the form", async ($, on) => {
    /** The setting goes off while the form is open, and the refusal names the branch typed. */
    const { it, pane } = await startForm($, on);
    await typeBranch($, pane, "login");
    it.files.delete(REPO_CONFIG);
    await pressStart($, pane);
    expect(await shown(pane)).toMatch(/"login"[\s\S]*worktrees\s+are\s+off/);
  });
});

describe("the start form with worktrees on", () => {
  test("has a field for the branch", async ($, on) => {
    /** The user can start a run from the pane alone. */
    const { pane } = await startForm($, on);
    expect(await pane.find({ key: "branch" })).toBeDefined();
  });

  test("gives the branch field the focus", async ($, on) => {
    /** It is the first thing to fill in. */
    const { pane } = await startForm($, on);
    expect((await pane.find({ key: "branch" }))?.props["autoFocus"]).toBe(true);
  });

  test("says that a branch is needed when it is left empty", async ($, on) => {
    /** The user sees what to fix without leaving the form. */
    const { pane } = await startForm($, on);
    await pressStart($, pane);
    expect(await shown(pane)).toMatch(/needs\s+a\s+branch/);
  });

  test("keeps the branch typed after a refusal", async ($, on) => {
    /** The user corrects the name instead of typing it again. */
    const { pane } = await startForm($, on);
    await typeBranch($, pane, "login");
    await pressStart($, pane);
    expect((await pane.find({ key: "branch" }))?.props["value"]).toBe("login");
  });

  test("moves from the branch field to the start button on escape", async () => {
    /** The branch field is left the way every other field is. */
    const focused: string[] = [];
    const $ = {
      ui: {
        focus: async ({ key }: { key: string }) => {
          focused.push(key);
          return {};
        },
      },
    } as unknown as EngineInterface;
    const control = new PaneControl();
    control.focused = "branch";
    await handleKey($, { component: "Pane", key: "escape" } as UiKeyInput, async () => ({}), control);
    expect(focused).toEqual(["start"]);
  });
});

describe("the pane of a run in a worktree", () => {
  test("shows the worktree's name above the state machine's", async ($, on) => {
    /** The user can tell which branch the open run works on. */
    const it = world(on);
    const station = { skill: "build-it", runner: "claude", model: "opus", next: {} };
    const run = {
      id: "run-1",
      owner: { processId: THIS_PROCESS, startedAt: THIS_START },
      folder: { path: WORKTREE, worktree: "login" },
      machine: { name: "ticketed", start: "build", defaultVisitLimit: 3, stations: { build: station }, inputs: {}, validators: {} },
      inputs: {},
      status: "halted",
      current: "build",
      enteredAt: 0,
      entry: { rerun: false },
      stations: { build: "halt" },
      visits: { build: 1 },
      haltedOn: [],
      answers: {},
      question: "Which database?",
      hookFailures: {},
      parts: { build: [{ kind: "session", state: "halt" }] },
      session: { id: "s1", runner: "claude", model: "opus" },
      denied: {},
    };
    it.store.set(`folder:${PROJECT}`, { value: run, version: 1 });
    await openSession($);
    expect(await shown(await mountPane($))).toMatch(/login[\s\S]*ticketed/);
  });
});

describe("the Claude Code host", () => {
  /** A mod interface over one folder and one file, which notes where each process starts. */
  function modWith(folders: (string | undefined)[] = []): EngineInterface {
    const known = { mtimeMs: 0, size: 0, isLink: false, version: 1 };
    return {
      process: {
        spawn: async function* ({ cwd }: { cwd?: string }) {
          folders.push(cwd);
          return { code: 0, signal: null };
        },
      },
      fs: {
        exists: async (path: string) => path === WORKTREE || path === CONFIG,
        stat: async (path: string) => {
          if (path === WORKTREE) return { kind: "dir", ...known };
          if (path === CONFIG) return { kind: "file", ...known };
          throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
        },
      },
    } as unknown as EngineInterface;
  }

  test("starts a process in the folder it is given", async () => {
    /** A run's processes work in its worktree. */
    const folders: (string | undefined)[] = [];
    await finish(claudeCodeHost(modWith(folders), PROJECT).startProcess("npm", ["test"], {}, WORKTREE));
    expect(folders).toEqual([WORKTREE]);
  });

  for (const [what, path, exists] of [
    ["a folder", WORKTREE, true],
    ["a path with nothing at it", "/gone", false],
    ["a file", CONFIG, false],
  ] as const) {
    test(`says ${exists ? "yes" : "no"} when asked whether ${what} is an existing folder`, async () => {
      /** The engine tells a deleted worktree from one that is there. */
      expect(await claudeCodeHost(modWith(), PROJECT).folderExists(path)).toBe(exists);
    });
  }
});

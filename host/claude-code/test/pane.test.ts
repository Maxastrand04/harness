import { describe, expect, mock, test } from "claude-code/testing";
import type { Engine, MockClock } from "claude-code/testing";
import type { EngineInterface, On, RenderInput } from "claude-code";
import type { RunOwner, RunSnapshot, StationState } from "../../../engine/snapshot.ts";
import { MissingFileError } from "../../errors/missing-file.ts";
import type { Host } from "../../host.ts";
import { Runs } from "../../runs.ts";
import { PANE_ID, PaneControl, drawPane, focusPane, togglePane } from "../pane.tsx";
import { ProcessTable, THIS_PROCESS, THIS_START, answerRunPs, spawnedPs } from "./process-table.ts";

// ---------------------------------------------------------------------------
// The world beneath the mod. Each `claude` session works until the test ends
// it, so no test starts a real one (PCR-0003).
// ---------------------------------------------------------------------------

const ENTERED = 1_000_000;
const GREEN = "#22c55e";
const PROJECT = "/work/shop";
const CONFIG = "/home/user/.config/harness/config.json";
const REPO_CONFIG = `${PROJECT}/.harness/config.json`;
/** A tool only the tests call, whose round trip lets the mod's background work move on. */
const PING = "mcp__test__ping";

type Held = Map<string, { value: unknown; version: number }>;

interface World {
  readonly clock: MockClock;
  readonly processes: ProcessTable;
  /** The ids of the panes the mod asked to open, in order. */
  readonly opened: string[];
  /** The mod's store, which outlives a session. */
  readonly store: Held;
  /** Every `claude` session so far, as a function that ends it with a report. */
  readonly sessions: ((report: Report) => void)[];
  /** Arguments of each `claude` session that ran, in order. */
  readonly sessionArgs: (readonly string[])[];
  /** Scripted failures for upcoming `claude` sessions; when empty, a session waits for `report()`. */
  readonly scripts: { readonly lines: readonly string[]; readonly exit: number }[];
  /** When set, Claude Code refuses to open a pane. */
  refusesPanes: boolean;
  /** The text of the global config file, or `undefined` when there is no such file. */
  config: string | undefined;
  /** The text of the project's repo config, or `undefined` when there is no such file. */
  repoConfig: string | undefined;
  /** How many times the mod read the global config file. */
  configReads: number;
}

interface Report {
  readonly result: "pass" | "fail" | "halt";
  readonly reason: string;
  readonly question: string | null;
}

const PASS: Report = { result: "pass", reason: "all done", question: null };
const FAIL: Report = { result: "fail", reason: "broken build", question: null };
const ASK: Report = { result: "halt", reason: "needs input", question: "Keep it?" };

const CONFIGURED = JSON.stringify({
  runners: { claude: {} },
  stations: {
    build: { skill: "build-it", runner: "claude", model: "opus" },
    review: { skill: "review-it", runner: "claude", model: "sonnet" },
  },
  stateMachines: {
    full: {
      start: "build",
      defaultVisitLimit: 3,
      stations: { build: { next: { pass: "review" } }, review: { next: { fail: "build" } } },
    },
    quick: { start: "build", defaultVisitLimit: 3, stations: { build: {} } },
    ticketed: {
      start: "build",
      defaultVisitLimit: 3,
      inputs: { ticket: { required: true }, note: { required: false } },
      stations: { build: {} },
    },
    broken: { start: "ghost", defaultVisitLimit: 3, stations: { ghost: {} } },
  },
});

/** A run whose stations are in the given states. The current one is the last that is not pending. */
function runWith(stations: Record<string, StationState>, changes: Partial<RunSnapshot> = {}): RunSnapshot {
  const names = Object.keys(stations);
  const current = names.filter((name) => stations[name] !== "pending").at(-1) ?? names[0] ?? "";
  const station = { skill: "do-it", runner: "claude", model: "opus", next: {} };
  return {
    id: "run-1",
    machine: {
      name: "full",
      start: names[0] ?? "",
      defaultVisitLimit: 3,
      stations: Object.fromEntries(names.map((name) => [name, station])),
      inputs: {},
      validators: {},
    },
    inputs: {},
    status: stations[current] === "running" ? "running" : stations[current] === "halt" ? "halted" : "ended",
    current,
    enteredAt: ENTERED,
    stations,
    visits: {},
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem: undefined,
    outcome: undefined,
    session: undefined,
    folder: { path: "/work/shop", worktree: undefined },
    owner: { processId: THIS_PROCESS, startedAt: THIS_START },
    entry: { rerun: false, message: undefined },
    result: undefined,
    hookFailures: {},
    parts: {},
    denied: {},
    ...changes,
  };
}

function world(on: On, env: Record<string, string> = { HOME: "/home/user" }): World {
  const it: World = {
    clock: mock.clock(on, { now: ENTERED }),
    processes: new ProcessTable(),
    opened: [],
    store: new Map(),
    sessions: [],
    sessionArgs: [],
    scripts: [],
    refusesPanes: false,
    config: CONFIGURED,
    repoConfig: undefined,
    configReads: 0,
  };
  mock.env(on, env);
  answerRunPs(on, it.processes);

  on("tool.call", { tool: PING }, () => ({ result: {} }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  on("command.run", () => ({ text: "Unknown command" }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => ({ value: { tool: `mcp__harness__${e.name}` } }));
  on("prompt.submit", (_, e) => ({ text: e.text }));
  on("ui.open", (_, e) => {
    if (it.refusesPanes) return { deny: "another mod holds this pane" };
    it.opened.push(e.id);
    return { value: { isPlaced: true } };
  });

  on("fs.read", (_, e) => {
    if (e.path === REPO_CONFIG && it.repoConfig !== undefined) return { value: it.repoConfig };
    if (e.path === CONFIG && it.config !== undefined) {
      it.configReads += 1;
      return { value: it.config };
    }
    return { deny: "ENOENT" };
  });
  on("fs.exists", (_, e) => ({ value: e.path === PROJECT || (e.path === CONFIG && it.config !== undefined) }));
  on("fs.stat", (_, e) => {
    const known = { mtimeMs: 0, isLink: false, version: 1 };
    if (e.path === PROJECT) return { value: { kind: "dir", size: 0, ...known } };
    if (e.path === CONFIG && it.config !== undefined) return { value: { kind: "file", size: it.config.length, ...known } };
    return { deny: "ENOENT" };
  });

  on("store.get", (_, e) => {
    const { value, version } = it.store.get(e.key) ?? { value: undefined, version: 0 };
    return e.isVersioned === true ? { value, version } : { value };
  });
  on("store.set", (_, e) => {
    const held = it.store.get(e.key)?.version ?? 0;
    if (e.ifVersion !== undefined && e.ifVersion !== held) return { value: { isSet: false, version: held } };
    put(it.store, e.key, e.value);
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: held + 1 } };
  });

  on("process.spawn", async function* (_, e, next) {
    const ps = spawnedPs(e, it.processes);
    if (ps !== undefined) return yield* ps;
    // The folder has no git to run.
    if (e.argv.includes("git")) throw new Error("failed to start: ENOENT");
    if (e.argv.includes("--version")) {
      yield { stream: "stdout", text: "2.1.0 (Claude Code)\n" };
      return { value: { code: 0, signal: null } };
    }
    it.sessionArgs.push([...e.argv]);
    const scripted = it.scripts.shift();
    if (scripted !== undefined) {
      for (const line of scripted.lines) yield { stream: "stdout", text: `${line}\n` };
      return { value: { code: scripted.exit, signal: null } };
    }
    const id = `s${it.sessions.length + 1}`;
    const resumed = e.argv[e.argv.indexOf("--resume") + 1];
    const report = await new Promise<Report | undefined>((resolve) => {
      it.sessions.push(resolve);
      next.signal.addEventListener("abort", () => resolve(undefined));
    });
    if (report === undefined) return { value: { code: null, signal: "SIGTERM" } };
    yield { stream: "stdout", text: printed(report, e.argv.includes("--resume") && resumed ? resumed : id) };
    return { value: { code: 0, signal: null } };
  });
  return it;
}

/** Keep a copy of a value as Claude Code would. */
function put(held: Held, key: string, value: unknown): void {
  const version = (held.get(key)?.version ?? 0) + 1;
  held.set(key, { value: JSON.parse(JSON.stringify(value)), version });
}

/** The run the mod stored last. */
function storedRun(it: World): RunSnapshot {
  return [...it.store.values()].at(-1)?.value as RunSnapshot;
}

/** What a `claude` session prints for a report. */
function printed(report: Report, id: string): string {
  const opening = { type: "system", subtype: "init", cwd: PROJECT, session_id: id };
  const closing = {
    type: "result",
    subtype: "success",
    is_error: false,
    api_error_status: null,
    session_id: id,
    result: JSON.stringify(report),
    structured_output: report,
    permission_denials: [],
  };
  return `${JSON.stringify(opening)}\n${JSON.stringify(closing)}\n`;
}

/** Let the mod's background work go as far as it can without time passing. */
async function settle($: Engine): Promise<void> {
  for (let i = 0; i < 40; i += 1) await $.tool.call({ tool: PING });
}

async function openSession($: Engine): Promise<void> {
  await $.session.start({ cwd: PROJECT, surface: "terminal", isInteractive: true });
  await settle($);
}

/** Type a slash command as the user does, and read what it prints. */
async function type($: Engine, command: string, args = ""): Promise<string> {
  const { text } = await $.command.run({
    command,
    args,
    origin: { kind: "composer" },
    presentation: { isFullscreen: false, columns: 80 },
  });
  await settle($);
  return text ?? "";
}

/** End the `claude` session that is working. */
async function report($: Engine, it: World, what: Report): Promise<void> {
  const end = it.sessions.at(-1);
  if (end === undefined) throw new Error("no claude session is working");
  end(what);
  await settle($);
}

/** A new session, with session state empty, in a folder an earlier session left a run in. */
async function withStoredRun($: Engine, on: On, run: RunSnapshot): Promise<World> {
  const it = world(on);
  put(it.store, `folder:${PROJECT}`, run);
  await openSession($);
  return it;
}

/** A session with a run of a state machine just started in it. */
async function withRun($: Engine, on: On, machine = "full"): Promise<World> {
  const it = world(on);
  await openSession($);
  await type($, "run", machine);
  return it;
}

/** The pane as Claude Code draws it on the terminal. */
function mountPane($: Engine) {
  return $.ui.mount({
    plugin: "harness",
    component: "Pane",
    requestId: "harness",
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

/** Everything the pane shows, as one text. */
async function shown(pane: Pane): Promise<string> {
  return (await pane.find({}))?.text ?? "";
}

/** Press a button the pane draws. A missing button fails the test rather than erroring. */
async function press($: Engine, pane: Pane, key: string): Promise<void> {
  expect(await pane.find({ key })).toBeDefined();
  await pane.press({ key });
  await settle($);
}

/** Type into a field the pane draws, leaving the text in it. A missing field fails the test rather than erroring. */
async function fill($: Engine, pane: Pane, key: string, text: string): Promise<void> {
  expect(await pane.find({ key })).toBeDefined();
  await pane.input({ key, text, kind: "change" });
  await settle($);
}

// ---------------------------------------------------------------------------
// The pane in a session
// ---------------------------------------------------------------------------

describe("opening the pane", () => {
  test("opens when /run starts a run", async ($, on) => {
    /** The user sees a run they started without asking for the pane. */
    const it = await withRun($, on);
    expect(it.opened).toEqual(["harness"]);
  });

  test("opens when the start tool starts a run", async ($, on) => {
    /** A run the main agent starts shows just the same. */
    const it = world(on);
    await openSession($);
    await $.tool.call({ tool: "mcp__harness__start", machine: "full", inputs: {} });
    await settle($);
    expect(it.opened).toEqual(["harness"]);
  });

  test("opens only for the run that started, not for one that was refused", async ($, on) => {
    /** A refused start has nothing to show. */
    const it = world(on);
    await openSession($);
    await type($, "run", "missing");
    await type($, "run", "full");
    expect(it.opened).toEqual(["harness"]);
  });

  test("stays as the user left it while the run moves on", async ($, on) => {
    /** A pane the user closed mid-run is not opened again by the next station. */
    const it = await withRun($, on);
    await report($, it, PASS);
    expect(it.opened).toEqual(["harness"]);
  });

  test("is not opened again by an answer", async ($, on) => {
    /** Answering a halted run continues it without opening the pane. */
    const it = await withRun($, on);
    await report($, it, ASK);
    const run = storedRun(it);
    await $.tool.call({ tool: "mcp__harness__answer", run: run.id, answer: "yes" });
    await settle($);
    expect(it.opened).toEqual(["harness"]);
  });

  test("opens on /harness in a folder with no run", async ($, on) => {
    /** The command opens the pane whether or not there is a run. */
    const it = world(on);
    await openSession($);
    await type($, "harness");
    expect(it.opened).toEqual(["harness"]);
  });

  test("waits for /harness in a new session with a stored run", async ($, on) => {
    /** A run from an earlier session does not open the pane by itself. */
    const it = await withStoredRun($, on, runWith({ build: "halt", review: "pending" }));
    await type($, "harness");
    expect(it.opened).toEqual(["harness"]);
  });

  test("shows a run whose pane Claude Code refused to open", async ($, on) => {
    /** The run starts anyway, and the pane can still be drawn later. */
    const it = world(on);
    it.refusesPanes = true;
    await openSession($);
    await type($, "run", "full");
    expect(await shown(await mountPane($))).toContain("build");
  });
});

describe("drawing the pane", () => {
  test("shows every station of the state machine when a run starts", async ($, on) => {
    /** The whole route is visible from the first moment. */
    await withRun($, on);
    expect(await shown(await mountPane($))).toMatch(/build.*review/s);
  });

  test("shows the first station running when a run starts", async ($, on) => {
    /** The station the run entered is the one that runs. */
    await withRun($, on);
    expect(await shown(await mountPane($))).toMatch(/build\s*running/);
  });

  test("shows the worktree's name above the state machine's", async ($, on) => {
    /** The user can tell which branch the open run works on. */
    const folder = { path: "/home/user/.harness/worktrees/shop/login", worktree: "login" };
    await withStoredRun($, on, runWith({ build: "halt" }, { folder, status: "halted", question: "Which database?" }));
    expect(await shown(await mountPane($))).toMatch(/login[\s\S]*full/);
  });

  test("shows the state machine's name", async ($, on) => {
    /** The header says which state machine runs. */
    await withRun($, on);
    expect(await shown(await mountPane($))).toContain("full");
  });

  test("shows how many stations are done", async ($, on) => {
    /** The header's count reaches the screen. */
    const it = await withRun($, on);
    await report($, it, PASS);
    expect(await shown(await mountPane($))).toContain("1 of 2 done");
  });

  test("draws a station in its state's colour", async ($, on) => {
    /** The colour of a row's description reaches the screen. */
    const it = await withRun($, on);
    await report($, it, PASS);
    const name = await (await mountPane($)).find({ type: "Text", text: "build" });
    expect(name?.props["color"]).toBe(GREEN);
  });

  test("draws a station that has not started dim", async ($, on) => {
    /** A row without a colour is dim, not plain. */
    await withRun($, on);
    const name = await (await mountPane($)).find({ type: "Text", text: "review" });
    expect(name?.props["dimColor"]).toBe(true);
  });

  test("changes an open pane's rows when the run moves on", async ($, on) => {
    /** A progress update redraws the pane with nobody asking. */
    const it = await withRun($, on);
    const pane = await mountPane($);
    await report($, it, PASS);
    expect(await shown(pane)).toMatch(/build\s*done.*review\s*running/s);
  });

  test("counts a running station's time up after one second", async ($, on) => {
    /** The open pane redraws itself as time passes. */
    const it = await withRun($, on);
    const pane = await mountPane($);
    await it.clock.advance(1_000);
    expect(await shown(pane)).toContain("0m 01s");
  });

  test("goes on counting every second", async ($, on) => {
    /** The timer does not stop after its first redraw. */
    const it = await withRun($, on);
    const pane = await mountPane($);
    for (let second = 0; second < 3; second += 1) await it.clock.advance(1_000);
    expect(await shown(pane)).toContain("0m 03s");
  });

  test("gives the next station a timer of its own", async ($, on) => {
    /** Time spent in an earlier station is not counted. */
    const it = await withRun($, on);
    await it.clock.advance(30_000);
    await report($, it, PASS);
    const pane = await mountPane($);
    await it.clock.advance(2_000);
    expect(await shown(pane)).toContain("0m 02s");
  });

  test("shows a station the run enters again as running", async ($, on) => {
    /** The earlier visit's outcome gives way to the new visit. */
    const it = await withRun($, on);
    await report($, it, PASS);
    await report($, it, FAIL);
    expect(await shown(await mountPane($))).toMatch(/build\s*running/);
  });

  test("starts a new timer for a station the run enters again", async ($, on) => {
    /** The new visit counts from its own start. */
    const it = await withRun($, on);
    await it.clock.advance(30_000);
    await report($, it, PASS);
    await it.clock.advance(30_000);
    await report($, it, FAIL);
    const pane = await mountPane($);
    await it.clock.advance(3_000);
    expect(await shown(pane)).toContain("0m 03s");
  });

  test("starts a new timer when an answer continues a station", async ($, on) => {
    /** Time spent waiting for the user is not counted. */
    const it = await withRun($, on);
    await report($, it, ASK);
    await it.clock.advance(600_000);
    const run = storedRun(it);
    await $.tool.call({ tool: "mcp__harness__answer", run: run.id, answer: "yes" });
    await settle($);
    const pane = await mountPane($);
    await it.clock.advance(4_000);
    expect(await shown(pane)).toContain("0m 04s");
  });

  test("keeps showing how each station ended once the run ends", async ($, on) => {
    /** An ended run stays on screen. */
    const it = await withRun($, on);
    const pane = await mountPane($);
    await report($, it, PASS);
    await report($, it, PASS);
    expect(await shown(pane)).toMatch(/build\s*done.*review\s*done/s);
  });

  test("shows a stopped station once the user ends the run", async ($, on) => {
    /** A run the user ended shows where it was cut off. */
    const it = await withRun($, on);
    const run = storedRun(it);
    await $.tool.call({ tool: "mcp__harness__end", run: run.id });
    await settle($);
    expect(await shown(await mountPane($))).toMatch(/build\s*stopped/);
  });

  test("draws the stored run after a reload", async ($, on) => {
    /** A freshly loaded mod shows the run where it stood. */
    await withStoredRun($, on, runWith({ build: "pass", review: "halt" }));
    expect(await shown(await mountPane($))).toMatch(/build\s*done.*review\s*halted/s);
  });

  test("keeps a running station's timer across a reload", async ($, on) => {
    /** The timer counts from the stored start, not from the reload. */
    const run = runWith({ build: "running" }, {
      enteredAt: ENTERED - 60_000,
      session: { id: "s1", runner: "claude", model: "opus" },
    });
    const it = await withStoredRun($, on, run);
    const pane = await mountPane($);
    await it.clock.advance(1_000);
    expect(await shown(pane)).toContain("1m 01s");
  });

  test("still draws the run after the conversation is cleared", async ($, on) => {
    /** Clearing the chat leaves the run and its pane alone. */
    await withRun($, on);
    await $.session.end({ reason: "clear", sessionId: "chat-1", resume: { kind: "none" } } as never);
    await settle($);
    expect(await shown(await mountPane($))).toMatch(/build\s*running/);
  });

  test("says there is no run in a folder without one", async ($, on) => {
    /** The pane /harness opens in a new folder is not left empty. */
    world(on);
    await openSession($);
    await type($, "harness");
    expect(await shown(await mountPane($))).toMatch(/no run/i);
  });
});

describe("listing the state machines", () => {
  test("shows every state machine in the config", async ($, on) => {
    /** The user sees what they can start without typing a name. */
    world(on);
    await openSession($);
    await type($, "harness");
    const text = await shown(await mountPane($));
    for (const name of ["full", "quick", "ticketed"]) expect(text).toContain(name);
  });

  test("shows each state machine's stations in order", async ($, on) => {
    /** The route of a state machine is visible before it starts. */
    world(on);
    await openSession($);
    await type($, "harness");
    const machine = await (await mountPane($)).find({ key: "machine:full" });
    expect(machine?.text).toMatch(/build.*review/s);
  });

  test("shows each state machine's declared inputs", async ($, on) => {
    /** The user knows what a state machine asks for before picking it. */
    world(on);
    await openSession($);
    await type($, "harness");
    const machine = await (await mountPane($)).find({ key: "machine:ticketed" });
    expect(machine?.text).toMatch(/ticket.*note/s);
  });

  test("offers the list again once a run has ended", async ($, on) => {
    /** A finished run does not stop the next one from starting in the pane. */
    const it = await withRun($, on, "quick");
    await report($, it, PASS);
    const pane = await mountPane($);
    await press($, pane, "new-run");
    expect(await shown(pane)).toContain("ticketed");
  });

  test("says where it looked when there is no config file", async ($, on) => {
    /** A user without a config learns where to put one. */
    const it = world(on);
    it.config = undefined;
    await openSession($);
    await type($, "harness");
    expect(await shown(await mountPane($))).toContain(CONFIG);
  });

  test("shows a config that is not valid", async ($, on) => {
    const it = world(on);
    it.config = "{";
    await openSession($);
    await type($, "harness");
    expect(await shown(await mountPane($))).toMatch(/not valid JSON/);
  });

  test("offers no state machine when the config is not valid", async ($, on) => {
    const it = world(on);
    it.config = "{";
    await openSession($);
    await type($, "harness");
    expect(await (await mountPane($)).find({ key: "machine:full" })).toBeUndefined();
  });

  test("shows a problem when HOME and HARNESS_CONFIG are unset", async ($, on) => {
    /** Missing environment variables show a problem instead of crashing the pane. */
    world(on, {});
    await openSession($);
    await type($, "harness");
    expect(await shown(await mountPane($))).toMatch(/HOME/);
  });
});

describe("starting a run from the pane", () => {
  /** A pane on a folder with no run. */
  async function listed($: Engine, on: On): Promise<{ it: World; pane: Pane }> {
    const it = world(on);
    await openSession($);
    await type($, "harness");
    return { it, pane: await mountPane($) };
  }

  test("starts no session when picking a state machine", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    expect(it.sessions).toHaveLength(0);
  });

  test("shows a field for the required input of the state machine picked", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    expect(await pane.find({ key: "input:ticket" })).toBeDefined();
  });

  test("shows a field for the optional input of the state machine picked", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    expect(await pane.find({ key: "input:note" })).toBeDefined();
  });

  for (const [when, repoConfig] of [
    ["there is no repo config", undefined],
    ["the repo config turns worktrees off", '{ "worktrees": false }'],
    ["the repo config can't be read", "{"],
  ] as const) {
    test(`shows its inputs and no branch field when ${when}`, async ($, on) => {
      /** Only a project with worktrees on asks for a branch. */
      const { it, pane } = await listed($, on);
      it.repoConfig = repoConfig;
      await press($, pane, "machine:ticketed");
      expect([await pane.find({ key: "input:ticket" }), await pane.find({ key: "branch" })]).toEqual([
        expect.anything(),
        undefined,
      ]);
    });
  }

  /** The start form of a project with worktrees on. */
  async function onWorktrees($: Engine, on: On): Promise<{ it: World; pane: Pane }> {
    const { it, pane } = await listed($, on);
    it.repoConfig = '{ "worktrees": true }';
    await press($, pane, "machine:ticketed");
    return { it, pane };
  }

  test("shows a branch field when the project has worktrees on", async ($, on) => {
    /** The user can start a run from the pane alone. */
    const { pane } = await onWorktrees($, on);
    expect(await pane.find({ key: "branch" })).toBeDefined();
  });

  test("gives the branch field the focus", async ($, on) => {
    /** It is the first thing to fill in. */
    const { pane } = await onWorktrees($, on);
    expect((await pane.find({ key: "branch" }))?.props["autoFocus"]).toBe(true);
  });

  test("says that a branch is needed when it is left empty", async ($, on) => {
    /** The user sees what to fix without leaving the form. */
    const { pane } = await onWorktrees($, on);
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/needs\s+a\s+branch/);
  });

  test("keeps the branch typed after a refusal", async ($, on) => {
    /** The user corrects the name instead of typing it again. */
    const { pane } = await onWorktrees($, on);
    await fill($, pane, "branch", "login");
    await press($, pane, "start");
    expect((await pane.find({ key: "branch" }))?.props["value"]).toBe("login");
  });

  test("gives the start the branch typed", async ($, on) => {
    /** The setting goes off while the form is open, and the refusal names the branch typed. */
    const { it, pane } = await onWorktrees($, on);
    await fill($, pane, "branch", "login");
    it.repoConfig = undefined;
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/"login"[\s\S]*worktrees\s+are\s+off/);
  });

  test("marks a required input", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    expect((await pane.find({ key: "input:ticket" }))?.props["label"]).toContain("required");
  });

  test("leaves an optional input unmarked", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    expect((await pane.find({ key: "input:note" }))?.props["label"]).not.toContain("required");
  });

  test("starts the state machine picked", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await fill($, pane, "input:ticket", "7");
    await fill($, pane, "input:note", "quickly");
    await press($, pane, "start");
    expect(storedRun(it).machine.name).toBe("ticketed");
  });

  test("passes the values typed as the run's inputs", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await fill($, pane, "input:ticket", "7");
    await fill($, pane, "input:note", "quickly");
    await press($, pane, "start");
    expect(storedRun(it).inputs).toEqual({ ticket: "7", note: "quickly" });
  });

  test("shows progress once the run has started", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await fill($, pane, "input:ticket", "7");
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/build\s*running/);
  });

  test("removes the start form once the run has started", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await fill($, pane, "input:ticket", "7");
    await press($, pane, "start");
    expect(await pane.find({ key: "start" })).toBeUndefined();
  });

  test("refuses to start with a required input empty, naming it", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/required input\s+"ticket"/);
  });

  test("starts no session when a required input is empty", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await press($, pane, "start");
    expect(it.sessions).toHaveLength(0);
  });

  test("keeps the form after a refusal", async ($, on) => {
    /** The user fixes the field and presses start again. */
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await press($, pane, "start");
    await fill($, pane, "input:ticket", "7");
    await press($, pane, "start");
    expect(storedRun(it).inputs).toEqual({ ticket: "7" });
  });

  test("shows config problems when a picked state machine is broken", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:broken");
    await press($, pane, "start");
    expect(await shown(pane)).toContain("ghost");
  });

  test("starts no session when a picked state machine is broken", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:broken");
    await press($, pane, "start");
    expect(it.sessions).toHaveLength(0);
  });

  test("stores no run when a picked state machine is broken", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:broken");
    await press($, pane, "start");
    expect(it.store.size).toBe(0);
  });

  test("shows the config's problems when it breaks while the form is open", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    it.config = "{";
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/not valid JSON/);
  });

  test("starts no session when the config breaks while the form is open", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    it.config = "{";
    await press($, pane, "start");
    expect(it.sessions).toHaveLength(0);
  });

  test("says so when the state machine picked has left the config", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    it.config = CONFIGURED.replace('"ticketed"', '"renamed"');
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/no state machine named\s+"ticketed"/);
  });

  test("returns to the list when the state machine picked has left the config", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    it.config = CONFIGURED.replace('"ticketed"', '"renamed"');
    await press($, pane, "start");
    expect(await pane.find({ key: "machine:renamed" })).toBeDefined();
  });

  test("returns to the list when the user presses Back", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await fill($, pane, "input:ticket", "7");
    await press($, pane, "back");
    expect(await pane.find({ key: "machine:full" })).toBeDefined();
  });

  test("clears typed inputs when the user presses Back", async ($, on) => {
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await fill($, pane, "input:ticket", "7");
    await press($, pane, "back");
    await press($, pane, "machine:ticketed");
    expect((await pane.find({ key: "input:ticket" }))?.props["value"]).toBe("");
  });

  test("ignores a second Start press while the first start is in flight", async ($, on) => {
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:quick");
    await Promise.all([pane.press({ key: "start" }), pane.press({ key: "start" })]);
    await settle($);
    await report($, it, ASK);
    expect(await shown(pane)).not.toMatch(/already in progress/i);
  });
});

describe("answering a halt from the pane", () => {
  test("shows the halted run's question", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    expect(await shown(await mountPane($))).toContain("Keep it?");
  });

  test("shows the halted station's name", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    expect(await shown(await mountPane($))).toMatch(/build/);
  });

  test("shows a field for the answer", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    expect(await (await mountPane($)).find({ key: "answer" })).toBeDefined();
  });

  test("records the answer typed", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    await fill($, pane, "answer", "yes");
    await press($, pane, "send-answer");
    expect(storedRun(it).answers).toEqual({ build: [{ question: "Keep it?", answer: "yes" }] });
  });

  test("resumes the halted run once the answer is sent", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    await fill($, pane, "answer", "yes");
    await press($, pane, "send-answer");
    expect(storedRun(it).status).toBe("running");
  });

  test("shows progress once the answer is sent", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    await fill($, pane, "answer", "yes");
    await press($, pane, "send-answer");
    expect(await shown(pane)).toMatch(/build\s*running/);
  });

  test("removes the answer field once the answer is sent", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    await fill($, pane, "answer", "yes");
    await press($, pane, "send-answer");
    expect(await pane.find({ key: "answer" })).toBeUndefined();
  });

  test("closes the halt view when the answer tool answers in chat", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    await $.tool.call({ tool: "mcp__harness__answer", run: storedRun(it).id, answer: "yes" });
    await settle($);
    expect(await pane.find({ key: "answer" })).toBeUndefined();
  });

  test("starts the next halt with an empty field after an answer in chat", async ($, on) => {
    /** Text typed for one question is never offered as the answer to another. */
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    await fill($, pane, "answer", "half an answ");
    await $.tool.call({ tool: "mcp__harness__answer", run: storedRun(it).id, answer: "yes" });
    await settle($);
    await report($, it, ASK);
    expect((await pane.find({ key: "answer" }))?.props["value"]).toBe("");
  });

  test("shows why an answer was refused", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    it.config = "{";
    await press($, pane, "send-answer");
    expect(await shown(pane)).toMatch(/not valid JSON/);
  });

  test("drops a refused answer's message once the answer is given in chat", async ($, on) => {
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    it.config = "{";
    await press($, pane, "send-answer");
    it.config = CONFIGURED;
    await $.tool.call({ tool: "mcp__harness__answer", run: storedRun(it).id, answer: "yes" });
    await settle($);
    await report($, it, ASK);
    expect(await shown(pane)).not.toMatch(/not valid JSON/);
  });

  test("drops a refused start's message once /run starts a run", async ($, on) => {
    const it = world(on);
    await openSession($);
    await type($, "harness");
    const pane = await mountPane($);
    await press($, pane, "machine:ticketed");
    await press($, pane, "start");
    await type($, "run", "quick");
    await report($, it, ASK);
    expect(await shown(pane)).not.toMatch(/required input/);
  });
});

describe("a paused run in the pane", () => {
  const PROBLEM_PRINTED = "You are not logged in";
  const cannotStart = () => ({ lines: [PROBLEM_PRINTED], exit: 1 });
  const sessionGone = () => ({
    lines: [
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        api_error_status: null,
        session_id: "s1",
        startup_failure_reason: "resume_target_not_found",
        errors: ["No conversation found"],
        permission_denials: [],
      }),
    ],
    exit: 1,
  });

  async function pausedAtStart($: Engine, on: On) {
    const it = world(on);
    it.scripts.push(cannotStart());
    await openSession($);
    await type($, "run", "quick");
    return { it, pane: await mountPane($) };
  }

  async function pausedAtLostSession($: Engine, on: On) {
    const it = await withRun($, on, "quick");
    await report($, it, ASK);
    it.scripts.push(sessionGone());
    await $.tool.call({ tool: "mcp__harness__answer", run: storedRun(it).id, answer: "yes" });
    await settle($);
    return { it, pane: await mountPane($) };
  }

  test("shows what was printed", async ($, on) => {
    /** The user sees the problem without asking the main agent. */
    const { pane } = await pausedAtStart($, on);
    expect(await shown(pane)).toContain(PROBLEM_PRINTED);
  });

  test("carries on when the user presses retry", async ($, on) => {
    /** The user can fix the problem and retry without the main agent. */
    const { it, pane } = await pausedAtStart($, on);
    await press($, pane, "retry");
    await report($, it, PASS);
    expect(storedRun(it).outcome).toBe("pass");
  });

  test("ends when the user presses end run", async ($, on) => {
    /** The user can give up on the run right there. */
    const { it, pane } = await pausedAtStart($, on);
    await press($, pane, "end-run");
    expect([storedRun(it).outcome, storedRun(it).stations["build"]]).toEqual(["stopped", "stopped"]);
  });

  test("starts a new session when the user presses start over", async ($, on) => {
    /** Pressing it is the user's agreement. */
    const { it, pane } = await pausedAtLostSession($, on);
    await press($, pane, "start-over");
    await report($, it, PASS);
    expect([it.sessionArgs.length, it.sessionArgs[2]?.includes("--resume")]).toEqual([3, false]);
  });

  test("offers no start over when the session never started", async ($, on) => {
    /** A plain retry already starts a new session, so there is nothing to choose. */
    const { pane } = await pausedAtStart($, on);
    expect(await pane.find({ key: "start-over" })).toBeUndefined();
  });

  test("shows why a retry was refused", async ($, on) => {
    /** A press that did nothing says what is in the way. */
    const { it, pane } = await pausedAtStart($, on);
    it.config = "{";
    await press($, pane, "retry");
    expect(await shown(pane)).toContain("JSON");
  });
});

// ---------------------------------------------------------------------------
// Toggling and focusing the pane
// ---------------------------------------------------------------------------

/**
 * Claude Code as far as togglePane and focusPane need it. It hands a pane the
 * keyboard a moment after it opens, and not while the prompt holds text.
 * Writing text into the prompt takes the keyboard back.
 */
class FakeClaude {
  pane: { isPlaced: boolean; isFocused: boolean } | undefined;
  draft = "";
  keepsKeyboard = false;
  openThrows = false;
  asksForKeyboard = false;
  readonly toasts: string[] = [];

  readonly $ = {
    ui: {
      open: async ({ id, focus }: { id: string; focus?: true }) => {
        if (this.openThrows) throw new Error("pane unavailable");
        if (id !== PANE_ID) throw new Error(`unexpected pane id ${id}`);
        this.pane = { isPlaced: true, isFocused: this.pane?.isFocused ?? false };
        this.asksForKeyboard = focus === true;
        return { isPlaced: true };
      },
      close: async () => {
        this.pane = undefined;
      },
      panes: async () =>
        this.pane === undefined ? [] : [{ id: PANE_ID, title: "Harness", isShown: this.pane.isPlaced, ...this.pane }],
      toast: (text: string) => void this.toasts.push(text),
    },
    prompt: {
      read: async () => ({ text: this.draft, cursor: this.draft.length }),
      fill: async ({ text, mode = "replace" }: { text: string; mode?: string }) => {
        this.draft = mode === "replace" ? text : this.draft + text;
        if (text !== "" && this.pane !== undefined) this.pane = { ...this.pane, isFocused: false };
        return { isFilled: true };
      },
    },
    clock: {
      sleep: async () => {
        if (this.asksForKeyboard && this.pane !== undefined && this.draft === "" && !this.keepsKeyboard) {
          this.pane = { ...this.pane, isFocused: true };
        }
        this.asksForKeyboard = false;
      },
    },
  } as unknown as EngineInterface;
}

/** Focus the pane and let the work it leaves running finish. */
async function focusAndSettle(claude: FakeClaude): Promise<void> {
  await focusPane(claude.$);
  for (let i = 0; i < 1_000; i += 1) await Promise.resolve();
}

describe("toggling the pane", () => {
  test("opens a closed pane", async () => {
    const claude = new FakeClaude();
    await togglePane(claude.$);
    expect(claude.pane?.isPlaced).toBe(true);
  });

  test("closes an open pane", async () => {
    const claude = new FakeClaude();
    claude.pane = { isPlaced: true, isFocused: false };
    await togglePane(claude.$);
    expect(claude.pane).toBeUndefined();
  });

  test("shows a pane that is open but was never drawn", async () => {
    const claude = new FakeClaude();
    claude.pane = { isPlaced: false, isFocused: false };
    await togglePane(claude.$);
    expect(claude.pane?.isPlaced).toBe(true);
  });
});

describe("focusing the pane", () => {
  test("opens a closed pane with the keyboard", async () => {
    const claude = new FakeClaude();
    await focusAndSettle(claude);
    expect(claude.pane?.isFocused).toBe(true);
  });

  test("gives an open pane the keyboard", async () => {
    const claude = new FakeClaude();
    claude.pane = { isPlaced: true, isFocused: false };
    await focusAndSettle(claude);
    expect(claude.pane?.isFocused).toBe(true);
  });

  test("gives the pane the keyboard while the prompt holds text", async () => {
    const claude = new FakeClaude();
    claude.draft = "fix the login";
    await focusAndSettle(claude);
    expect(claude.pane?.isFocused).toBe(true);
  });

  test("leaves the prompt empty once the pane has the keyboard", async () => {
    const claude = new FakeClaude();
    claude.draft = "fix the login";
    await focusAndSettle(claude);
    expect(claude.draft).toBe("");
  });

  test("puts the text back when the pane is refused the keyboard", async () => {
    const claude = new FakeClaude();
    claude.draft = "fix the login";
    claude.keepsKeyboard = true;
    await focusAndSettle(claude);
    expect(claude.draft).toBe("fix the login");
  });

  test("puts the text back when opening the pane throws", async () => {
    const claude = new FakeClaude();
    claude.draft = "fix the login";
    claude.openThrows = true;
    await focusAndSettle(claude);
    expect(claude.draft).toBe("fix the login");
  });

  test("tells the user nothing when the pane gets the keyboard", async () => {
    const claude = new FakeClaude();
    await focusAndSettle(claude);
    expect(claude.toasts).toEqual([]);
  });

  test("keeps what the user typed before the text came back", async () => {
    const claude = new FakeClaude();
    claude.draft = "fix the login";
    claude.keepsKeyboard = true;
    await focusPane(claude.$);
    claude.draft = " page";
    for (let i = 0; i < 1_000; i += 1) await Promise.resolve();
    expect(claude.draft).toBe("fix the login page");
  });

  test("tells the user when the pane is refused the keyboard", async () => {
    const claude = new FakeClaude();
    claude.keepsKeyboard = true;
    await focusAndSettle(claude);
    expect(claude.toasts).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Button hotkeys and initial focus
// ---------------------------------------------------------------------------

async function controlProp(pane: Pane, key: string, name: "hotkey" | "autoFocus"): Promise<unknown> {
  return (await pane.find({ key }))?.props[name];
}

function configWithKeybindings(keybindings: Record<string, string>): string {
  return JSON.stringify({ ...JSON.parse(CONFIGURED), keybindings });
}

async function startForm($: Engine, machine: string): Promise<Pane> {
  const pane = await mountPane($);
  await press($, pane, `machine:${machine}`);
  return pane;
}

describe("pane button keys", () => {
  test("the start button has the key the user set", async ($, on) => {
    const it = world(on);
    it.config = configWithKeybindings({ "pane.start": "g" });
    await openSession($);
    expect(await controlProp(await startForm($, "ticketed"), "start", "hotkey")).toBe("g");
  });

  test("the start button has no key when its action is off", async ($, on) => {
    const it = world(on);
    it.config = configWithKeybindings({ "pane.start": "ctrl+s" });
    await openSession($);
    expect(await controlProp(await startForm($, "ticketed"), "start", "hotkey")).toBeUndefined();
  });

  test("the start button has its default key", async ($, on) => {
    world(on);
    await openSession($);
    expect(await controlProp(await startForm($, "ticketed"), "start", "hotkey")).toBe("s");
  });

  test("the back button has its default key", async ($, on) => {
    world(on);
    await openSession($);
    expect(await controlProp(await startForm($, "ticketed"), "back", "hotkey")).toBe("b");
  });

  test("the send button has its default key", async ($, on) => {
    await withStoredRun($, on, runWith({ build: "halt" }, { question: "Keep it?" }));
    expect(await controlProp(await mountPane($), "send-answer", "hotkey")).toBe("a");
  });

  test("the new run button has its default key", async ($, on) => {
    await withStoredRun($, on, runWith({ build: "pass" }));
    expect(await controlProp(await mountPane($), "new-run", "hotkey")).toBe("n");
  });
});

describe("the control that has focus first", () => {
  test("is the first state machine in the list", async ($, on) => {
    world(on);
    await openSession($);
    expect(await controlProp(await mountPane($), "machine:full", "autoFocus")).toBe(true);
  });

  test("is the first field of a start form", async ($, on) => {
    world(on);
    await openSession($);
    expect(await controlProp(await startForm($, "ticketed"), "input:ticket", "autoFocus")).toBe(true);
  });

  test("is the start button of a form with no fields", async ($, on) => {
    world(on);
    await openSession($);
    expect(await controlProp(await startForm($, "quick"), "start", "autoFocus")).toBe(true);
  });

  test("is the answer field of a halted run", async ($, on) => {
    await withStoredRun($, on, runWith({ build: "halt" }, { question: "Keep it?" }));
    expect(await controlProp(await mountPane($), "answer", "autoFocus")).toBe(true);
  });

  test("is the retry button of a paused run", async ($, on) => {
    await withStoredRun(
      $,
      on,
      runWith({ build: "paused" }, { status: "paused", problem: { station: "build", step: "start", printed: "boom", timesInARow: 1 } }),
    );
    expect(await controlProp(await mountPane($), "retry", "autoFocus")).toBe(true);
  });

  test("is the new run button of an ended run", async ($, on) => {
    await withStoredRun($, on, runWith({ build: "pass" }));
    expect(await controlProp(await mountPane($), "new-run", "autoFocus")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Following focus onto a new screen, which Claude Code raises no event for
// ---------------------------------------------------------------------------

describe("the focused control on a new screen", () => {
  const machine = (inputs: object) => ({ start: "build", defaultVisitLimit: 3, inputs, stations: { build: {} } });
  const config = JSON.stringify({
    runners: { claude: {} },
    stations: { build: { skill: "build-it", runner: "claude", model: "opus" } },
    stateMachines: { ticketed: machine({ ticket: { required: true } }), quick: machine({}) },
  });

  /** A pane in a folder whose latest run is the one given, if any. */
  function paneOn(run?: RunSnapshot) {
    const control = new PaneControl();
    const host = {
      loadUnfinished: async () => (run?.status === "ended" ? undefined : run),
      thisOwner: async () => THIS_SESSION,
      environmentVariable: async () => undefined,
      homeFolder: async () => "/home/user",
      readTextFile: async (path: string) => {
        if (path === CONFIG) return config;
        throw new MissingFileError(path);
      },
    } as unknown as Host;
    control.runs = new Runs(host, PROJECT, async () => {});
    const element = () => null;
    const $ = {
      ui: { resolve: () => ({ Box: element, Text: element, Button: element, Input: element }), invalidate: () => {} },
      state: { get: async () => ({ value: run, version: 1 }) },
      clock: { now: async () => ENTERED },
    } as unknown as EngineInterface;
    return { control, draw: () => drawPane($, {} as RenderInput<"Pane">, control) };
  }

  test("is the first field of a start form", async () => {
    const { control, draw } = paneOn();
    await draw();
    control.screen = { kind: "form", machine: "ticketed" };
    await draw();
    expect(control.focused).toBe("input:ticket");
  });

  test("is the start button of a form with no fields", async () => {
    const { control, draw } = paneOn();
    control.screen = { kind: "form", machine: "quick" };
    await draw();
    expect(control.focused).toBe("start");
  });

  test("is the answer field of a halted run", async () => {
    const { control, draw } = paneOn(runWith({ build: "halt" }));
    await draw();
    expect(control.focused).toBe("answer");
  });

  test("is the retry button of a paused run", async () => {
    const { control, draw } = paneOn(runWith({ build: "paused" }, { status: "paused" }));
    await draw();
    expect(control.focused).toBe("retry");
  });

  test("leaves the field behind when the form closes", async () => {
    const { control, draw } = paneOn();
    control.screen = { kind: "form", machine: "ticketed" };
    await draw();
    control.screen = { kind: "list" };
    await draw();
    expect(control.focused).toBe("machine:ticketed");
  });

  test("stays where the user moved it when the same screen is drawn again", async () => {
    const { control, draw } = paneOn(runWith({ build: "halt" }));
    await draw();
    control.focused = "send-answer";
    await draw();
    expect(control.focused).toBe("send-answer");
  });
});

// ---------------------------------------------------------------------------
// Runs owned by another session
// ---------------------------------------------------------------------------

const THIS_SESSION: RunOwner = { processId: THIS_PROCESS, startedAt: THIS_START };
const OTHER_SESSION: RunOwner = { processId: 100, startedAt: "Fri Jan  1 09:00:00 2027" };
/** Longer than the pane may take to notice that another session's run changed. */
const A_WHILE = 10_000;
const ANOTHER_OWNS = /another session owns/i;

function othersRun(status: "running" | "halted" | "paused", changes: Partial<RunSnapshot> = {}): RunSnapshot {
  return runWith(
    { build: status === "halted" ? "halt" : status },
    {
      owner: OTHER_SESSION,
      status,
      question: status === "halted" ? "Keep it?" : undefined,
      problem:
        status === "paused"
          ? { station: "build", step: "start", printed: "You are not logged in", timesInARow: 1 }
          : undefined,
      session: { id: "s1", runner: "claude", model: "opus" },
      ...changes,
    },
  );
}

/** Open this session beside another session that owns the given run. */
async function besideOwner($: Engine, on: On, run: RunSnapshot): Promise<World> {
  const it = world(on);
  it.processes.started.set(OTHER_SESSION.processId, OTHER_SESSION.startedAt);
  put(it.store, `folder:${PROJECT}`, run);
  await openSession($);
  return it;
}

/** Open this session beside the run's owner, and then have the owner's process go away. */
async function ownerGoes($: Engine, on: On, run: RunSnapshot): Promise<World> {
  const it = await besideOwner($, on, run);
  it.processes.started.delete(OTHER_SESSION.processId);
  await it.clock.advance(A_WHILE);
  await settle($);
  return it;
}

describe("the pane while another session owns the run", () => {
  test("says so", async ($, on) => {
    await besideOwner($, on, othersRun("running"));
    expect(await shown(await mountPane($))).toMatch(ANOTHER_OWNS);
  });

  test("shows no stations", async ($, on) => {
    await besideOwner($, on, othersRun("running"));
    expect(await shown(await mountPane($))).not.toContain("build");
  });

  for (const [status, key] of [["halted", "send-answer"], ["paused", "retry"]] as const) {
    test(`has no buttons for a ${status} run`, async ($, on) => {
      /** The run is acted on in the session that owns it. */
      await besideOwner($, on, othersRun(status));
      expect(await (await mountPane($)).find({ key })).toBeUndefined();
    });
  }

  test("shows the state machines to start once the run has ended there", async ($, on) => {
    /** The open pane notices by itself that the folder is free. */
    const it = await besideOwner($, on, othersRun("running"));
    const pane = await mountPane($);
    put(
      it.store,
      `folder:${PROJECT}`,
      othersRun("running", { status: "ended", outcome: "pass", stations: { build: "pass" } }),
    );
    await it.clock.advance(A_WHILE);
    await settle($);
    expect(await pane.find({ key: "machine:quick" })).toBeDefined();
  });

  test("stops redrawing once the other session's run has ended", async ($, on) => {
    /** Stale session state from another session's running run must not keep the 1-second timer redrawing. */
    const it = await besideOwner($, on, othersRun("running"));
    const pane = await mountPane($);
    put(
      it.store,
      `folder:${PROJECT}`,
      othersRun("running", { status: "ended", outcome: "pass", stations: { build: "pass" } }),
    );
    await it.clock.advance(A_WHILE);
    await settle($);
    expect(await pane.find({ key: "machine:quick" })).toBeDefined();
    const readsAfterEnd = it.configReads;
    await it.clock.advance(A_WHILE);
    await settle($);
    expect(it.configReads).toBe(readsAfterEnd);
  });
});

describe("the pane once the owner is gone", () => {
  test("offers to take the run over", async ($, on) => {
    /** The open pane notices by itself that the owner is gone. */
    const it = await besideOwner($, on, othersRun("running"));
    const pane = await mountPane($);
    it.processes.started.delete(OTHER_SESSION.processId);
    await it.clock.advance(A_WHILE);
    await settle($);
    expect((await pane.find({ key: "take-over" }))?.text).toContain("Take over");
  });

  test("shows a cut-off station as interrupted", async ($, on) => {
    await ownerGoes($, on, othersRun("running"));
    expect(await shown(await mountPane($))).toMatch(/build\s*interrupted/);
  });

  test("starts no agent until someone takes the run over", async ($, on) => {
    /** The user decides, since the run was not this session's. */
    const it = await ownerGoes($, on, othersRun("running"));
    expect(it.sessions).toHaveLength(0);
  });

  test("makes this session the owner when the user presses Take over", async ($, on) => {
    const it = await ownerGoes($, on, othersRun("running"));
    await press($, await mountPane($), "take-over");
    expect(storedRun(it).owner).toEqual(THIS_SESSION);
  });

  test("carries a cut-off run on when the user presses Take over", async ($, on) => {
    const it = await ownerGoes($, on, othersRun("running"));
    await press($, await mountPane($), "take-over");
    expect(it.sessions).toHaveLength(1);
  });

  for (const [status, key] of [["halted", "answer"], ["paused", "retry"]] as const) {
    test(`shows what a ${status} run waits for when the user presses Take over`, async ($, on) => {
      /** The run stands where it stood, and this session can act on it. */
      await ownerGoes($, on, othersRun(status));
      const pane = await mountPane($);
      await press($, pane, "take-over");
      expect(await pane.find({ key })).toBeDefined();
    });
  }

  test("says another session owns the run when that one took it over first", async ($, on) => {
    /** Two panes may offer the same run. */
    const it = await ownerGoes($, on, othersRun("halted"));
    const pane = await mountPane($);
    it.processes.started.set(300, "Fri Jan  1 12:00:00 2027");
    put(
      it.store,
      `folder:${PROJECT}`,
      othersRun("halted", { owner: { processId: 300, startedAt: "Fri Jan  1 12:00:00 2027" } }),
    );
    await press($, pane, "take-over");
    expect(await shown(pane)).toMatch(ANOTHER_OWNS);
  });

  test("does not leak a lost take-over refusal onto the machine list once that run ends", async ($, on) => {
    /** A refusal from losing a take-over race must clear once the pane switches to the other-session view. */
    const it = await ownerGoes($, on, othersRun("halted"));
    const pane = await mountPane($);
    it.processes.started.set(300, "Fri Jan  1 12:00:00 2027");
    put(
      it.store,
      `folder:${PROJECT}`,
      othersRun("halted", { owner: { processId: 300, startedAt: "Fri Jan  1 12:00:00 2027" } }),
    );
    await press($, pane, "take-over");
    put(
      it.store,
      `folder:${PROJECT}`,
      othersRun("halted", { status: "ended", outcome: "pass", stations: { build: "pass" } }),
    );
    await it.clock.advance(A_WHILE);
    await settle($);
    expect(await pane.find({ key: "machine:quick" })).toBeDefined();
    expect(await shown(pane)).not.toMatch(ANOTHER_OWNS);
  });
});

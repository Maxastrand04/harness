import { describe, expect, mock, test } from "claude-code/testing";
import type { Engine, MockClock } from "claude-code/testing";
import type { On } from "claude-code";
import type { RunSnapshot, StationState } from "../../../engine/snapshot.ts";

// ---------------------------------------------------------------------------
// The world beneath the mod. Each `claude` session works until the test ends
// it, so no test starts a real one (PCR-0003).
// ---------------------------------------------------------------------------

const ENTERED = 1_000_000;
const GREEN = "#22c55e";
const PROJECT = "/work/shop";
const CONFIG = "/home/user/.config/harness/config.json";
/** A tool only the tests call, whose round trip lets the mod's background work move on. */
const PING = "mcp__test__ping";

type Held = Map<string, { value: unknown; version: number }>;

interface World {
  readonly clock: MockClock;
  /** The ids of the panes the mod asked to open, in order. */
  readonly opened: string[];
  /** The mod's store, which outlives a session. */
  readonly store: Held;
  /** Every `claude` session so far, as a function that ends it with a report. */
  readonly sessions: ((report: Report) => void)[];
  /** When set, Claude Code refuses to open a pane. */
  refusesPanes: boolean;
  /** The text of the global config file, or `undefined` when there is no such file. */
  config: string | undefined;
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
    outcome: undefined,
    session: undefined,
    denied: {},
    ...changes,
  };
}

function world(on: On, env: Record<string, string> = { HOME: "/home/user" }): World {
  const it: World = {
    clock: mock.clock(on, { now: ENTERED }),
    opened: [],
    store: new Map(),
    sessions: [],
    refusesPanes: false,
    config: CONFIGURED,
  };
  mock.env(on, env);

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

  on("fs.read", (_, e) => (e.path === CONFIG && it.config !== undefined ? { value: it.config } : { deny: "ENOENT" }));
  on("fs.exists", (_, e) => ({ value: e.path === CONFIG && it.config !== undefined }));
  on("fs.stat", (_, e) =>
    e.path === CONFIG && it.config !== undefined
      ? { value: { kind: "file", size: it.config.length, mtimeMs: 0, isLink: false, version: 1 } }
      : { deny: "ENOENT" },
  );

  on("store.get", (_, e) => {
    const { value, version } = it.store.get(e.key) ?? { value: undefined, version: 0 };
    return { value: e.isVersioned === true ? { value, version } : value };
  });
  on("store.set", (_, e) => {
    put(it.store, e.key, e.value);
    return { value: undefined };
  });

  on("process.spawn", async function* (_, e, next) {
    if (e.argv.includes("--version")) {
      yield { stream: "stdout", text: "2.1.0 (Claude Code)\n" };
      return { value: { code: 0, signal: null } };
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
    const run = runWith({ build: "running" }, { enteredAt: ENTERED - 60_000 });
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

  test("shows a config that is not valid and offers no state machine", async ($, on) => {
    /** A broken config is named in the pane, and nothing can be started from it. */
    const it = world(on);
    it.config = "{";
    await openSession($);
    await type($, "harness");
    const pane = await mountPane($);
    expect(await shown(pane)).toMatch(/not valid JSON/);
    expect(await pane.find({ key: "machine:full" })).toBeUndefined();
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

  test("shows a field for each input of the state machine picked", async ($, on) => {
    /** Picking a state machine asks for what it declares. */
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    expect(it.sessions).toHaveLength(0);
    expect(await pane.find({ key: "input:ticket" })).toBeDefined();
    expect(await pane.find({ key: "input:note" })).toBeDefined();
  });

  test("marks the required inputs", async ($, on) => {
    /** The user sees which fields they can leave empty. */
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    const required = await pane.find({ key: "input:ticket" });
    const optional = await pane.find({ key: "input:note" });
    expect(required?.props["label"]).toContain("required");
    expect(optional?.props["label"]).not.toContain("required");
  });

  test("starts the run with the values typed", async ($, on) => {
    /** The start button goes through the entry point the command and the tool use. */
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await fill($, pane, "input:ticket", "7");
    await fill($, pane, "input:note", "quickly");
    await press($, pane, "start");
    expect(storedRun(it).machine.name).toBe("ticketed");
    expect(storedRun(it).inputs).toEqual({ ticket: "7", note: "quickly" });
  });

  test("switches to progress once the run has started", async ($, on) => {
    /** The form gives way to the run's stations. */
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await fill($, pane, "input:ticket", "7");
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/build\s*running/);
    expect(await pane.find({ key: "start" })).toBeUndefined();
  });

  test("refuses to start with a required input empty, naming it", async ($, on) => {
    /** The refusal says which field to fill, and no run starts. */
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/required input\s+"ticket"/);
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

  test("shows config problems and starts no run", async ($, on) => {
    /** A state machine the config does not hold together is named, not started. */
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:broken");
    await press($, pane, "start");
    expect(await shown(pane)).toContain("ghost");
    expect(it.sessions).toHaveLength(0);
    expect(it.store.size).toBe(0);
  });

  test("shows the config's problems when it breaks while the form is open", async ($, on) => {
    /** A config edited mid-form is named in the pane rather than leaving it blank. */
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    it.config = "{";
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/not valid JSON/);
    expect(it.sessions).toHaveLength(0);
  });

  test("says so when the state machine picked has left the config", async ($, on) => {
    /** The pane names the missing state machine and goes back to the list. */
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    it.config = CONFIGURED.replace('"ticketed"', '"renamed"');
    await press($, pane, "start");
    expect(await shown(pane)).toMatch(/no state machine named\s+"ticketed"/);
    expect(await pane.find({ key: "machine:renamed" })).toBeDefined();
  });

  test("returns to the list when the user presses Back", async ($, on) => {
    /** A user who picked the wrong state machine can go back without starting it. */
    const { pane } = await listed($, on);
    await press($, pane, "machine:ticketed");
    await fill($, pane, "input:ticket", "7");
    await press($, pane, "back");
    expect(await pane.find({ key: "machine:full" })).toBeDefined();
    await press($, pane, "machine:ticketed");
    expect((await pane.find({ key: "input:ticket" }))?.props["value"]).toBe("");
  });

  test("ignores a second Start press while the first start is in flight", async ($, on) => {
    /** Double-clicking Start does not store a stale refusal for a later halt. */
    const { it, pane } = await listed($, on);
    await press($, pane, "machine:quick");
    await Promise.all([pane.press({ key: "start" }), pane.press({ key: "start" })]);
    await settle($);
    await report($, it, ASK);
    expect(await shown(pane)).toContain("Keep it?");
    expect(await shown(pane)).not.toMatch(/already in progress/i);
  });
});

describe("answering a halt from the pane", () => {
  test("shows the halted station and its question", async ($, on) => {
    /** The user sees what the run needs without reading the chat. */
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    const text = await shown(pane);
    expect(text).toContain("Keep it?");
    expect(text).toMatch(/build/);
    expect(await pane.find({ key: "answer" })).toBeDefined();
  });

  test("continues the run with the answer typed", async ($, on) => {
    /** The send button answers through the same path as the answer tool. */
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    await fill($, pane, "answer", "yes");
    await press($, pane, "send-answer");
    expect(storedRun(it).answers).toEqual({ build: ["yes"] });
    expect(storedRun(it).status).toBe("running");
  });

  test("returns to progress once the answer is sent", async ($, on) => {
    /** The halt view gives way to the stations. */
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    await fill($, pane, "answer", "yes");
    await press($, pane, "send-answer");
    expect(await shown(pane)).toMatch(/build\s*running/);
    expect(await pane.find({ key: "answer" })).toBeUndefined();
  });

  test("closes the halt view when the answer tool answers in chat", async ($, on) => {
    /** An answer given elsewhere leaves nothing to answer in the pane. */
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    expect(await pane.find({ key: "answer" })).toBeDefined();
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

  test("drops a refused answer's message once the answer is given in chat", async ($, on) => {
    /** The next halt does not show why an earlier answer was refused. */
    const it = await withRun($, on);
    await report($, it, ASK);
    const pane = await mountPane($);
    it.config = "{";
    await press($, pane, "send-answer");
    expect(await shown(pane)).toMatch(/not valid JSON/);
    it.config = CONFIGURED;
    await $.tool.call({ tool: "mcp__harness__answer", run: storedRun(it).id, answer: "yes" });
    await settle($);
    await report($, it, ASK);
    expect(await shown(pane)).not.toMatch(/not valid JSON/);
  });

  test("drops a refused start's message once /run starts a run", async ($, on) => {
    /** A halt shows only refusals of its own. */
    const it = world(on);
    await openSession($);
    await type($, "harness");
    const pane = await mountPane($);
    await press($, pane, "machine:ticketed");
    await press($, pane, "start");
    await type($, "run", "quick");
    await report($, it, ASK);
    expect(await shown(pane)).toContain("Keep it?");
    expect(await shown(pane)).not.toMatch(/required input/);
  });
});

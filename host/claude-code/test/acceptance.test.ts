import { describe, expect, mock, test } from "claude-code/testing";
import type { Engine, MockClock } from "claude-code/testing";
import type { On } from "claude-code";
import type { RunSnapshot, StationState } from "../../../engine/snapshot.ts";
import { runSection } from "../../../ui/run-section.ts";
import type { Row } from "../../../ui/section.ts";

// ---------------------------------------------------------------------------
// What the pane says about a run
// ---------------------------------------------------------------------------

const ENTERED = 1_000_000;
const GREEN = "#22c55e";
const CYAN = "#06b6d4";
const RED = "#ef4444";
const YELLOW = "#eab308";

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

function rowOf(run: RunSnapshot, station: string, now = ENTERED): Row | undefined {
  return runSection(run, now).rows.find(({ text }) => text === station);
}

describe("the run's section", () => {
  test("is titled with the state machine's name", () => {
    /** The header names the state machine the run is of. */
    expect(runSection(runWith({ build: "running" }), ENTERED).title).toBe("full");
  });

  test("counts the stations that passed", () => {
    /** The header says how many stations are done out of all of them. */
    const run = runWith({ plan: "pass", build: "running", review: "pending" });
    expect(runSection(run, ENTERED).note).toBe("1 of 3 done");
  });

  test("leaves a failed station out of the count", () => {
    /** Only a station that passed is done. */
    const run = runWith({ plan: "pass", build: "fail", review: "pending" });
    expect(runSection(run, ENTERED).note).toBe("1 of 3 done");
  });

  test("counts none done when the first station has only started", () => {
    /** A run that has just started has nothing done. */
    expect(runSection(runWith({ build: "running", review: "pending" }), ENTERED).note).toBe("0 of 2 done");
  });

  test("has a row per station in the state machine's order", () => {
    /** Every station shows, whether or not the run has reached it. */
    const run = runWith({ plan: "pass", build: "running", review: "pending" });
    expect(runSection(run, ENTERED).rows.map(({ text }) => text)).toEqual(["plan", "build", "review"]);
  });

  test("says there is no run when the folder has had none", () => {
    /** The section stands in for a missing run with one row that says so. */
    const said = runSection(undefined, ENTERED).rows.map(({ text }) => text);
    expect(said).toEqual([expect.stringMatching(/no run/i)]);
  });
});

describe("a station's row", () => {
  const looks: [StationState, string, string | undefined, string][] = [
    ["pending", "○", undefined, "not started"],
    ["pass", "✓", GREEN, "done"],
    ["fail", "✗", RED, "failed"],
    ["halt", "✗", RED, "halted"],
    ["stopped", "■", YELLOW, "stopped"],
  ];
  for (const [state, symbol, colour, note] of looks) {
    test(`shows its symbol, colour and word when its state is ${state}`, () => {
      /** Each state has the one look the pane gives it, and no timer. */
      const row = rowOf(runWith({ first: "pass", build: state }), "build", ENTERED + 5_000);
      expect(row).toEqual({ symbol, colour, text: "build", note });
    });
  }

  test("is cyan while the station runs", () => {
    /** A running station keeps today's colour. */
    expect(rowOf(runWith({ build: "running" }), "build")?.colour).toBe(CYAN);
  });

  test("turns its symbol every second while the station runs", () => {
    /** The spinner shows that something still works. */
    const run = runWith({ build: "running" });
    const first = rowOf(run, "build", ENTERED)?.symbol;
    expect(rowOf(run, "build", ENTERED + 1_000)?.symbol).not.toBe(first);
  });

  test("shows how long a running station has run", () => {
    /** The timer counts from when the run entered the station. */
    expect(rowOf(runWith({ build: "running" }), "build", ENTERED + 65_000)?.note).toBe("running 1m 05s");
  });

  test("starts the timer at zero", () => {
    /** A station entered this moment has run for no time. */
    expect(rowOf(runWith({ build: "running" }), "build", ENTERED)?.note).toBe("running 0m 00s");
  });

  test("shows zero when the clock was set back", () => {
    /** A start time ahead of the clock never gives a negative timer. */
    expect(rowOf(runWith({ build: "running" }), "build", ENTERED - 5_000)?.note).toBe("running 0m 00s");
  });

  test("counts hours and minutes from an hour on", () => {
    /** A long station's timer drops its seconds, as in today's pane. */
    expect(rowOf(runWith({ build: "running" }), "build", ENTERED + 3_723_000)?.note).toBe("running 1h 02m");
  });

  test("shows no timer when the run holds no start time", () => {
    /** A run stored before start times existed still shows its running station. */
    const run = runWith({ build: "running" }, { enteredAt: undefined });
    expect(rowOf(run, "build")?.note).toBe("running");
  });
});

// ---------------------------------------------------------------------------
// The world beneath the mod. Each `claude` session works until the test ends
// it, so no test starts a real one (PCR-0003).
// ---------------------------------------------------------------------------

const PROJECT = "/work/shop";
const CONFIG = "/home/user/.config/harness/config.json";
/** A tool only the tests call, whose round trip lets the mod's background work move on. */
const PING = "mcp__test__ping";

type Held = Map<string, { value: unknown; version: number }>;

interface World {
  readonly clock: MockClock;
  /** The ids of the panes the mod asked to open, in order. */
  readonly opened: string[];
  readonly commands: string[];
  /** The mod's store, which outlives a session. */
  readonly store: Held;
  /** Every `claude` session so far, as a function that ends it with a report. */
  readonly sessions: ((report: Report) => void)[];
  /** When set, Claude Code refuses to open a pane. */
  refusesPanes: boolean;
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
  },
});

function world(on: On): World {
  const it: World = {
    clock: mock.clock(on, { now: ENTERED }),
    opened: [],
    commands: [],
    store: new Map(),
    sessions: [],
    refusesPanes: false,
  };
  mock.env(on, { HOME: "/home/user" });

  on("tool.call", { tool: PING }, () => ({ result: {} }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  on("command.run", () => ({ text: "Unknown command" }));
  on("command.register", (_, e) => {
    it.commands.push(e.name);
    return { value: { command: e.name } };
  });
  on("tool.register", (_, e) => ({ value: { tool: `mcp__harness__${e.name}` } }));
  on("prompt.submit", (_, e) => ({ text: e.text }));
  on("ui.open", (_, e) => {
    if (it.refusesPanes) return { deny: "another mod holds this pane" };
    it.opened.push(e.id);
    return { value: { isPlaced: true } };
  });

  on("fs.read", (_, e) => (e.path === CONFIG ? { value: CONFIGURED } : { deny: "ENOENT" }));
  on("fs.exists", (_, e) => ({ value: e.path === CONFIG }));
  on("fs.stat", (_, e) =>
    e.path === CONFIG
      ? { value: { kind: "file", size: CONFIGURED.length, mtimeMs: 0, isLink: false, version: 1 } }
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
      placement: "dock",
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

  test("registers the /harness command", async ($, on) => {
    /** The user can find the pane's command in the command list. */
    const it = world(on);
    await openSession($);
    expect(it.commands).toContain("harness");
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

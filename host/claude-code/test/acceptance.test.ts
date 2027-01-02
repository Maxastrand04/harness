import { describe, expect, mock, test } from "claude-code/testing";
import type { Engine, MockClock } from "claude-code/testing";
import type { On } from "claude-code";
import type { RunOwner, RunSnapshot } from "../../../engine/snapshot.ts";
import { ProcessTable, THIS_PROCESS, THIS_START, answerRunPs, spawnedPs } from "./process-table.ts";

// ---------------------------------------------------------------------------
// This session, and the store and processes it shares with another one. No test
// starts a real `claude` (PCR-0003).
// ---------------------------------------------------------------------------

const PROJECT = "/work/shop";
const KEY = `folder:${PROJECT}`;
const CONFIG = "/home/user/.config/harness/config.json";
/** A tool only the tests call, whose round trip lets the mod's background work move on. */
const PING = "mcp__test__ping";
const THIS_SESSION: RunOwner = { processId: THIS_PROCESS, startedAt: THIS_START };
const OTHER_SESSION: RunOwner = { processId: 100, startedAt: "Fri Jan  1 09:00:00 2027" };
/** Longer than the pane may take to notice that another session's run changed. */
const A_WHILE = 10_000;

const CONFIGURED = JSON.stringify({
  runners: { claude: {} },
  stations: { build: { skill: "build-it", runner: "claude", model: "opus" } },
  stateMachines: { quick: { start: "build", defaultVisitLimit: 3, stations: { build: {} } } },
});

interface World {
  readonly clock: MockClock;
  readonly processes: ProcessTable;
  readonly store: Map<string, { value: unknown; version: number }>;
  /** How many `claude` sessions the mod has started. Each works until the test ends. */
  agents: number;
  /** Called right before the store decides on a write. */
  beforeWrite: () => void;
}

function world(on: On, env: Record<string, string> = {}): World {
  const it: World = {
    clock: mock.clock(on, { now: 1_000_000 }),
    processes: new ProcessTable(),
    store: new Map(),
    agents: 0,
    beforeWrite: () => {},
  };
  it.processes.started.set(OTHER_SESSION.processId, OTHER_SESSION.startedAt);
  mock.env(on, { HOME: "/home/user", ...env });
  answerRunPs(on, it.processes);

  on("tool.call", { tool: PING }, () => ({ result: {} }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => ({ value: { tool: `mcp__harness__${e.name}` } }));
  on("prompt.submit", (_, e) => ({ text: e.text }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("fs.read", (_, e) => (e.path === CONFIG ? { value: CONFIGURED } : { deny: "ENOENT" }));
  on("fs.exists", (_, e) => ({ value: e.path === CONFIG }));
  on("fs.stat", (_, e) =>
    e.path === CONFIG
      ? { value: { kind: "file", size: CONFIGURED.length, mtimeMs: 0, isLink: false, version: 1 } }
      : { deny: "ENOENT" },
  );
  on("store.get", (_, e) => {
    const { value, version } = it.store.get(e.key) ?? { value: undefined, version: 0 };
    return e.isVersioned === true ? { value, version } : { value };
  });
  on("store.set", (_, e) => {
    it.beforeWrite();
    const held = it.store.get(e.key)?.version ?? 0;
    if (e.ifVersion !== undefined && e.ifVersion !== held) return { value: { isSet: false, version: held } };
    put(it, e.value);
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: held + 1 } };
  });
  on("process.spawn", async function* (_, e, next) {
    const ps = spawnedPs(e, it.processes);
    if (ps !== undefined) return yield* ps;
    if (e.argv.includes("--version")) {
      yield { stream: "stdout", text: "2.1.0 (Claude Code)\n" };
      return { value: { code: 0, signal: null } };
    }
    it.agents += 1;
    await new Promise<void>((resolve) => next.signal.addEventListener("abort", () => resolve()));
    return { value: { code: null, signal: "SIGTERM" } };
  });
  return it;
}

/** Store the folder's run, as this or another session would. */
function put(it: World, run: unknown): void {
  const version = (it.store.get(KEY)?.version ?? 0) + 1;
  it.store.set(KEY, { value: JSON.parse(JSON.stringify(run)), version });
}

const stored = (it: World) => it.store.get(KEY)?.value as RunSnapshot | undefined;

/** A run another session owns, in its station `build`. */
function othersRun(status: "running" | "halted" | "paused", changes: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    id: "run-1",
    owner: OTHER_SESSION,
    machine: {
      name: "quick",
      start: "build",
      defaultVisitLimit: 3,
      stations: { build: { skill: "build-it", runner: "claude", model: "opus", next: {} } },
      inputs: {},
      validators: {},
    },
    inputs: {},
    status,
    current: "build",
    enteredAt: 1_000_000,
    stations: { build: status === "halted" ? "halt" : status },
    visits: { build: 1 },
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: status === "halted" ? "Keep it?" : undefined,
    problem:
      status === "paused"
        ? { station: "build", step: "start", printed: "You are not logged in", timesInARow: 1 }
        : undefined,
    outcome: undefined,
    session: { id: "s1", runner: "claude", model: "opus" },
    denied: {},
    ...changes,
  };
}

async function settle($: Engine): Promise<void> {
  for (let i = 0; i < 40; i += 1) await $.tool.call({ tool: PING });
}

/** Open this session in a folder that holds the run, if any. */
async function opened($: Engine, it: World, run?: RunSnapshot): Promise<void> {
  if (run !== undefined) put(it, run);
  await $.session.start({ cwd: PROJECT, surface: "terminal", isInteractive: true });
  await settle($);
}

/** Open this session beside the run's owner, and then have the owner's process go away. */
async function ownerGoes($: Engine, it: World, run: RunSnapshot): Promise<void> {
  await opened($, it, run);
  it.processes.started.delete(OTHER_SESSION.processId);
  await it.clock.advance(A_WHILE);
  await settle($);
}

/** Call one of the mod's tools as the main agent does, and read what it reads. */
async function call($: Engine, tool: string, input: Record<string, unknown>): Promise<string> {
  let reply: unknown;
  try {
    reply = await $.tool.call({ tool: `mcp__harness__${tool}`, ...input });
  } catch (error) {
    reply = String(error);
  }
  await settle($);
  return JSON.stringify(reply);
}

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

async function shown(pane: Pane): Promise<string> {
  return (await pane.find({}))?.text ?? "";
}

/** Press "Take over". A missing button fails the test rather than erroring. */
async function pressTakeOver($: Engine, pane: Pane): Promise<void> {
  expect(await pane.find({ key: "take-over" })).toBeDefined();
  await pane.press({ key: "take-over" });
  await settle($);
}

const ANOTHER_OWNS = /another session owns/i;
const TAKE_OVER_FIRST = /take the run over/i;

// ---------------------------------------------------------------------------
// Telling sessions apart
// ---------------------------------------------------------------------------

describe("owning a run in Claude Code", () => {
  test("stores this session's process with a run it starts", async ($, on) => {
    /** Another session can look the process up. */
    const it = world(on);
    await opened($, it);
    await call($, "start", { machine: "quick" });
    expect(stored(it)?.owner).toEqual(THIS_SESSION);
  });

  test("starts no second agent on a station another session works on", async ($, on) => {
    /** The steps from the bug report. */
    const it = world(on);
    await opened($, it, othersRun("running"));
    expect(it.agents).toBe(0);
  });

  test("knows the owner from a session in another time zone", async ($, on) => {
    /** A start time reads the same whatever zone a session is set to. */
    const it = world(on, { TZ: "Europe/Stockholm" });
    await opened($, it, othersRun("running"));
    expect(it.agents).toBe(0);
  });

  test("knows the owner from a session in another language", async ($, on) => {
    /** A start time reads the same whatever language a session is set to. */
    const it = world(on, { LANG: "sv_SE.UTF-8" });
    await opened($, it, othersRun("running"));
    expect(it.agents).toBe(0);
  });

  test("leaves the run alone when processes can't be looked up", async ($, on) => {
    /** A run that may be owned counts as owned. */
    const it = world(on);
    it.processes.broken = true;
    await opened($, it, othersRun("running"));
    expect(it.agents).toBe(0);
  });

  test("takes over when another process has the owner's id", async ($, on) => {
    /** The same id with another start time is another process. */
    const it = world(on);
    it.processes.started.set(OTHER_SESSION.processId, "Fri Jan  1 15:30:00 2027");
    await opened($, it, othersRun("halted"));
    expect(stored(it)?.owner).toEqual(THIS_SESSION);
  });

  test("leaves a run alone that another session stored a moment earlier", async ($, on) => {
    /** The store refuses the second of two sessions that start at once. */
    const it = world(on);
    await opened($, it);
    it.beforeWrite = () => {
      it.beforeWrite = () => {};
      put(it, othersRun("running"));
    };
    await call($, "start", { machine: "quick" });
    expect(stored(it)?.id).toBe("run-1");
  });

  test("refuses to start a run when its own process can't be found", async ($, on) => {
    /** The refusal says why. */
    const it = world(on);
    it.processes.broken = true;
    await opened($, it);
    expect(await call($, "start", { machine: "quick" })).toMatch(/could not be identified/i);
  });
});

// ---------------------------------------------------------------------------
// The pane
// ---------------------------------------------------------------------------

describe("the pane while another session owns the run", () => {
  test("says so", async ($, on) => {
    const it = world(on);
    await opened($, it, othersRun("running"));
    expect(await shown(await mountPane($))).toMatch(ANOTHER_OWNS);
  });

  test("shows no stations", async ($, on) => {
    const it = world(on);
    await opened($, it, othersRun("running"));
    expect(await shown(await mountPane($))).not.toContain("build");
  });

  for (const [status, key] of [["halted", "send-answer"], ["paused", "retry"]] as const) {
    test(`has no buttons for a ${status} run`, async ($, on) => {
      /** The run is acted on in the session that owns it. */
      const it = world(on);
      await opened($, it, othersRun(status));
      expect(await (await mountPane($)).find({ key })).toBeUndefined();
    });
  }

  test("shows the state machines to start once the run has ended there", async ($, on) => {
    /** The open pane notices by itself that the folder is free. */
    const it = world(on);
    await opened($, it, othersRun("running"));
    const pane = await mountPane($);
    put(it, othersRun("running", { status: "ended", outcome: "pass", stations: { build: "pass" } }));
    await it.clock.advance(A_WHILE);
    await settle($);
    expect(await pane.find({ key: "machine:quick" })).toBeDefined();
  });
});

describe("the pane once the owner is gone", () => {
  test("offers to take the run over", async ($, on) => {
    /** The open pane notices by itself that the owner is gone. */
    const it = world(on);
    await opened($, it, othersRun("running"));
    const pane = await mountPane($);
    it.processes.started.delete(OTHER_SESSION.processId);
    await it.clock.advance(A_WHILE);
    await settle($);
    expect((await pane.find({ key: "take-over" }))?.text).toContain("Take over");
  });

  test("shows a cut-off station as interrupted", async ($, on) => {
    const it = world(on);
    await ownerGoes($, it, othersRun("running"));
    expect(await shown(await mountPane($))).toMatch(/build\s*interrupted/);
  });

  test("starts no agent until someone takes the run over", async ($, on) => {
    /** The user decides, since the run was not this session's. */
    const it = world(on);
    await ownerGoes($, it, othersRun("running"));
    expect(it.agents).toBe(0);
  });

  test("makes this session the owner when the user presses Take over", async ($, on) => {
    const it = world(on);
    await ownerGoes($, it, othersRun("running"));
    await pressTakeOver($, await mountPane($));
    expect(stored(it)?.owner).toEqual(THIS_SESSION);
  });

  test("carries a cut-off run on when the user presses Take over", async ($, on) => {
    const it = world(on);
    await ownerGoes($, it, othersRun("running"));
    await pressTakeOver($, await mountPane($));
    expect(it.agents).toBe(1);
  });

  for (const [status, key] of [["halted", "answer"], ["paused", "retry"]] as const) {
    test(`shows what a ${status} run waits for when the user presses Take over`, async ($, on) => {
      /** The run stands where it stood, and this session can act on it. */
      const it = world(on);
      await ownerGoes($, it, othersRun(status));
      const pane = await mountPane($);
      await pressTakeOver($, pane);
      expect(await pane.find({ key })).toBeDefined();
    });
  }

  test("says another session owns the run when that one took it over first", async ($, on) => {
    /** Two panes may offer the same run. */
    const it = world(on);
    await ownerGoes($, it, othersRun("halted"));
    const pane = await mountPane($);
    it.processes.started.set(300, "Fri Jan  1 12:00:00 2027");
    put(it, othersRun("halted", { owner: { processId: 300, startedAt: "Fri Jan  1 12:00:00 2027" } }));
    await pressTakeOver($, pane);
    expect(await shown(pane)).toMatch(ANOTHER_OWNS);
  });
});

// ---------------------------------------------------------------------------
// The main agent's tools
// ---------------------------------------------------------------------------

/** Every tool that acts on a run, with how the run has to stand for it. */
const TOOLS = [
  ["start", "running", { machine: "quick" }],
  ["answer", "halted", { run: "run-1", answer: "yes" }],
  ["retry", "paused", { run: "run-1" }],
  ["end", "running", { run: "run-1" }],
] as const;

describe("the main agent's tools on a run this session does not own", () => {
  for (const [tool, status, input] of TOOLS) {
    test(`${tool} says another session owns the run`, async ($, on) => {
      const it = world(on);
      await opened($, it, othersRun(status));
      expect(await call($, tool, input)).toMatch(ANOTHER_OWNS);
    });

    test(`${tool} says to take the run over once the owner is gone`, async ($, on) => {
      const it = world(on);
      await ownerGoes($, it, othersRun(status));
      expect(await call($, tool, input)).toMatch(TAKE_OVER_FIRST);
    });
  }
});

describe("the take_over tool", () => {
  test("makes this session the owner once the last one is gone", async ($, on) => {
    /** The agent can do what the user's button does. */
    const it = world(on);
    await ownerGoes($, it, othersRun("halted"));
    await call($, "take_over", { run: "run-1" });
    expect(stored(it)?.owner).toEqual(THIS_SESSION);
  });

  for (const [status, waitsOn] of [["halted", "Keep it?"], ["paused", "You are not logged in"]] as const) {
    test(`tells the agent what a ${status} run waits on`, async ($, on) => {
      /** The agent sees what the user would see in the pane. */
      const it = world(on);
      await ownerGoes($, it, othersRun(status));
      expect(await call($, "take_over", { run: "run-1" })).toContain(waitsOn);
    });
  }

  test("is refused while the owner exists, and says so", async ($, on) => {
    const it = world(on);
    await opened($, it, othersRun("halted"));
    expect(await call($, "take_over", { run: "run-1" })).toMatch(ANOTHER_OWNS);
  });

  test("is refused to a station's own agent, and says so", async ($, on) => {
    /** A station's session has the mod too, and must never own the run it works for. */
    const it = world(on, { HARNESS_CHILD: "1" });
    it.processes.started.delete(OTHER_SESSION.processId);
    await opened($, it, othersRun("running"));
    expect(await call($, "take_over", { run: "run-1" })).toMatch(/station's (own )?(agent|session)/i);
  });
});

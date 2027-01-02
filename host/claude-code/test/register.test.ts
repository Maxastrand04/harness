import { describe, expect, test } from "claude-code/testing";
import type { Engine } from "claude-code/testing";
import type { On } from "claude-code";
import type { RunOwner, RunSnapshot } from "../../../engine/snapshot.ts";
import { ProcessTable, THIS_PROCESS, THIS_START, answerRunPs, spawnedPs } from "./process-table.ts";

// ---------------------------------------------------------------------------
// The world beneath the mod: files, storage, session state, the chat, and a
// scripted `claude` command, so no test starts a real session (PCR-0003).
// ---------------------------------------------------------------------------

const PROJECT = "/work/shop";
const OTHER_PROJECT = "/work/blog";
const HOME = "/home/user";
const CONFIG = `${HOME}/.config/harness/config.json`;

/** A tool only the tests call. Every call is a round trip that lets the mod's background work move on. */
const PING = "mcp__test__ping";

type Json = Record<string, unknown>;

/** What one `claude` session prints, piece by piece, and its exit code. `works` keeps it running until it is stopped. */
interface Script {
  readonly pieces: readonly string[];
  readonly exit: number;
  readonly works?: boolean;
}

/** A `claude` session the mod started, as the child itself would see it. */
interface Session {
  readonly args: readonly string[];
  readonly prompt: string;
  readonly folder: string | undefined;
  readonly variables: Readonly<Record<string, string>>;
  stopped: boolean;
}

class World {
  readonly files = new Map<string, string>();
  readonly readErrors = new Map<string, string>();
  readonly variables: Record<string, string> = { HOME };
  /** What each `claude` session does, in the order they start. */
  readonly scripts: Script[] = [];
  readonly sessions: Session[] = [];
  /** What the mod told the main agent, in order. */
  readonly messages: string[] = [];
  readonly commands: string[] = [];
  readonly tools: string[] = [];
  readonly toasts: string[] = [];
  /** The mod's store, which outlives a session. */
  readonly store = new Map<string, { value: unknown; version: number }>();
  /** The running processes on this computer, as `ps` sees them. */
  readonly processes = new ProcessTable();
  /** Session state, which a new session starts without. */
  state = new Map<string, { value: unknown; version: number }>();
  claudeInstalled = true;
  /** When set, every write to the mod's store is refused with this reason. */
  storeBroken: string | undefined = undefined;
  /** Called right before the store decides on a write. */
  beforeStoreSet: () => void = () => {};
  /** Called as each `claude` session starts. */
  onSession: () => void = () => {};

  /** The run in session state, as the pane would read it. */
  get run(): RunSnapshot | undefined {
    return this.state.get("run")?.value as RunSnapshot | undefined;
  }
}

/** Put a world beneath the mod. */
function world(on: On, config: Json | string = globalConfig()): World {
  const it = new World();
  it.files.set(CONFIG, typeof config === "string" ? config : JSON.stringify(config));

  answerRunPs(on, it.processes);

  // A timer that is due at once fires, and any other waits for as long as the test lasts.
  on("clock.now", () => ({ value: 0 }));
  on("clock.sleep", (_, e, next) => due(e.ms, next.signal));
  on("clock.after", (_, e, next) => due(e.ms, next.signal));
  on("clock.every", (_, e, next) => due(e.ms, next.signal));
  on("tool.call", { tool: PING }, () => ({ result: {} }));

  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("command.register", (_, e) => {
    it.commands.push(e.name);
    return { value: { command: e.name } };
  });
  on("tool.register", (_, e) => {
    it.tools.push(e.name);
    return { value: { tool: `mcp__harness__${e.name}` } };
  });
  on("prompt.submit", (_, e) => {
    it.messages.push(e.text);
    return { text: e.text };
  });
  on("ui.toast", (_, e) => {
    it.toasts.push(e.text ?? "");
    return { value: undefined };
  });

  on("env.get", (_, e) => ({ value: it.variables[e.name] }));
  on("fs.read", (_, e) => {
    const error = it.readErrors.get(e.path);
    if (error !== undefined) return { deny: error };
    const text = it.files.get(e.path);
    return text === undefined ? { deny: "ENOENT" } : { value: text };
  });
  on("fs.exists", (_, e) => ({ value: it.files.has(e.path) || e.path === PROJECT || e.path === OTHER_PROJECT }));
  on("fs.stat", (_, e) => {
    if (e.path === PROJECT || e.path === OTHER_PROJECT) {
      return { value: { kind: "dir", size: 0, mtimeMs: 0, isLink: false, version: 1 } };
    }
    const text = it.files.get(e.path);
    if (text === undefined) return { deny: "ENOENT" };
    return { value: { kind: "file", size: text.length, mtimeMs: 0, isLink: false, version: 1 } };
  });

  on("store.get", (_, e) => {
    const { value, version } = it.store.get(e.key) ?? { value: undefined, version: 0 };
    return e.isVersioned === true ? { value, version } : { value };
  });
  on("store.set", (_, e) => {
    it.beforeStoreSet();
    if (it.storeBroken !== undefined) return { deny: it.storeBroken };
    const held = it.store.get(e.key)?.version ?? 0;
    if (e.ifVersion !== undefined && e.ifVersion !== held) return { value: { isSet: false, version: held } };
    it.store.set(e.key, { value: JSON.parse(JSON.stringify(e.value)), version: held + 1 });
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: held + 1 } };
  });
  on("store.delete", (_, e) => {
    it.store.delete(e.key);
    return { value: e.ifVersion === undefined ? undefined : { isDeleted: true, version: 0 } };
  });
  on("store.keys", () => ({ value: [...it.store.keys()] }));
  on("state.get", (_, e) => ({ value: it.state.get(e.key) ?? { value: undefined, version: 0 } }));
  on("state.set", (_, e) => {
    const version = (it.state.get(e.key)?.version ?? 0) + 1;
    it.state.set(e.key, { value: JSON.parse(JSON.stringify(e.value)), version });
    return { value: { isSet: true, version } };
  });

  on("process.spawn", async function* (_, e, next) {
    const ps = spawnedPs(e, it.processes);
    if (ps !== undefined) return yield* ps;
    const child = unwrapped(e.argv, { ...it.variables, ...e.env });
    if (child.command !== "claude" || !it.claudeInstalled) {
      throw new Error(`failed to start: ENOENT: Executable not found in $PATH: "${child.command}"`);
    }
    if (child.args.includes("--version")) {
      yield { stream: "stdout", text: "2.1.0 (Claude Code)\n" };
      return { value: { code: 0, signal: null } };
    }
    const session: Session = {
      args: child.args,
      prompt: child.args.at(-1) ?? "",
      folder: e.cwd,
      variables: child.variables,
      stopped: false,
    };
    it.sessions.push(session);
    it.onSession();
    const script = it.scripts.shift() ?? passes();
    for (const text of script.pieces) yield { stream: "stdout", text };
    if (script.works === true) {
      await new Promise<void>((resolve) => {
        next.signal.addEventListener("abort", () => {
          session.stopped = true;
          resolve();
        });
      });
      return { value: { code: null, signal: "SIGTERM" } };
    }
    return { value: { code: script.exit, signal: null } };
  });

  return it;
}

/** Answer a timer that is due at once, and hold any other until it is cancelled. */
async function due(ms: number, cancelled: AbortSignal): Promise<{ value: undefined }> {
  if (ms > 0) await new Promise<void>((resolve) => cancelled.addEventListener("abort", () => resolve()));
  return { value: undefined };
}

/** The command a child runs, with `env -u NAME`, `env NAME=value` and `env --` in front of it taken off. */
function unwrapped(argv: readonly string[], inherited: Readonly<Record<string, string>>) {
  const variables = { ...inherited };
  const runsEnv = ["env", "/usr/bin/env"].includes(argv[0] ?? "");
  const rest = argv.slice(runsEnv ? 1 : 0);
  if (runsEnv) {
    for (;;) {
      if (rest[0] === "-u") delete variables[rest.splice(0, 2)[1] ?? ""];
      else if (rest[0] === "--") rest.shift();
      else if (rest[0]?.includes("=")) {
        const [name = "", ...value] = (rest.shift() ?? "").split("=");
        variables[name] = value.join("=");
      } else break;
    }
  }
  return { command: rest[0], args: rest.slice(1), variables };
}

// ---------------------------------------------------------------------------
// What a `claude` session prints
// ---------------------------------------------------------------------------

function session(answer: Json, id: string, denied: readonly [tool: string, input: Json][] = []): Script {
  const opening = { type: "system", subtype: "init", cwd: PROJECT, session_id: id };
  const closing = {
    type: "result",
    subtype: "success",
    is_error: false,
    api_error_status: null,
    session_id: id,
    result: JSON.stringify(answer),
    structured_output: answer,
    permission_denials: denied.map(([tool_name, tool_input], n) => ({ tool_name, tool_use_id: `t${n}`, tool_input })),
  };
  return { pieces: [`${JSON.stringify(opening)}\n`, `${JSON.stringify(closing)}\n`], exit: 0 };
}

const passes = (id = "s1", denied: [string, Json][] = []): Script =>
  session({ result: "pass", reason: "all done", question: null }, id, denied);
const fails = (id = "s1"): Script => session({ result: "fail", reason: "broken build", question: null }, id);
const asks = (question: string, id = "s1", denied: [string, Json][] = []): Script =>
  session({ result: "halt", reason: "needs input", question }, id, denied);
const works = (): Script => ({ pieces: [], exit: 0, works: true });
/** A session that gives its id and then works until it is stopped. */
const worksAs = (id = "s1"): Script => ({
  pieces: [`${JSON.stringify({ type: "system", subtype: "init", cwd: PROJECT, session_id: id })}\n`],
  exit: 0,
  works: true,
});
const PROBLEM_PRINTED = "You are not logged in";
const cannotStart = (): Script => ({ pieces: [`${PROBLEM_PRINTED}\n`], exit: 1 });
const sessionGone = (): Script => ({
  pieces: [
    `${JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      api_error_status: null,
      session_id: "s1",
      startup_failure_reason: "resume_target_not_found",
      errors: ["No conversation found"],
      permission_denials: [],
    })}\n`,
  ],
  exit: 1,
});

// ---------------------------------------------------------------------------
// A config with made-up stations, and acting on the mod
// ---------------------------------------------------------------------------

function globalConfig(): Json {
  return {
    runners: { claude: {} },
    stations: {
      build: { skill: "build-it", runner: "claude", model: "opus" },
      review: { skill: "review-it", runner: "claude", model: "sonnet" },
    },
    stateMachines: {
      full: {
        start: "build",
        defaultVisitLimit: 3,
        inputs: { ticket: { required: true }, note: { required: false } },
        stations: { build: { next: { pass: "review" } }, review: {} },
      },
      quick: { start: "build", defaultVisitLimit: 3, stations: { build: {} } },
      once: { start: "build", defaultVisitLimit: 1, stations: { build: {} } },
    },
  };
}

/** The config with one part changed. */
function configWith(change: (config: any) => void): Json {
  const config = globalConfig();
  change(config);
  return config;
}

/** Let the mod's background work go as far as it can. */
async function settle($: Engine): Promise<void> {
  for (let i = 0; i < 40; i += 1) await $.tool.call({ tool: PING });
}

function open($: Engine, cwd: string = PROJECT): Promise<unknown> {
  return $.session.start({ cwd, surface: "terminal", isInteractive: true });
}

/** A new Claude Code session over the same store, which session state does not reach. */
async function openAnew($: Engine, it: World, cwd: string = PROJECT): Promise<void> {
  it.state = new Map();
  await open($, cwd);
  await settle($);
}

interface Reply {
  readonly failed: boolean;
  readonly text: string;
}

/** Call one of the mod's tools as the main agent does, and read what the agent reads. */
async function call($: Engine, tool: string, input: Json): Promise<Reply> {
  const answer = (await $.tool.call({ tool: `mcp__harness__${tool}`, ...input })) as Json;
  await settle($);
  const failed = answer["deny"] !== undefined || answer["isError"] === true;
  return { failed, text: JSON.stringify(answer["deny"] ?? answer["content"] ?? answer["result"] ?? answer["text"] ?? "") };
}

/** Type `/run` as the user does, and read what it prints. */
async function type($: Engine, args: string): Promise<string> {
  const { text } = await $.command.run({
    command: "run",
    args,
    origin: { kind: "composer" },
    presentation: { isFullscreen: false, columns: 80 },
  });
  await settle($);
  return text ?? "";
}

/** Start a run through the tool and give back its id. */
async function started($: Engine, it: World, machine = "quick", inputs: Json = {}): Promise<string> {
  const reply = await call($, "start", { machine, inputs });
  if (reply.failed) throw new Error(`start failed: ${reply.text}`);
  const id = it.run?.id;
  if (id === undefined) throw new Error("no run is in session state");
  return id;
}

/** The values a flag of a `claude` command line takes, up to the next flag. */
function valuesOf(session: Session | undefined, flag: string): string[] {
  const args = session?.args ?? [];
  const from = args.indexOf(flag) + 1;
  if (from === 0) return [];
  const length = args.slice(from).findIndex((value) => value.startsWith("--"));
  return args.slice(from, length === -1 ? undefined : from + length);
}

// ---------------------------------------------------------------------------

describe("loading the mod", () => {
  test("registers the /run command", async ($, on) => {
    /** The user can type /run once the session has started. */
    const it = world(on);
    await open($);
    expect(it.commands).toContain("run");
  });

  test("registers the /harness command", async ($, on) => {
    /** The user can find the pane's command in the command list. */
    const it = world(on);
    await open($);
    expect(it.commands).toContain("harness");
  });

  test("registers the start, answer, retry, end and take_over tools", async ($, on) => {
    /** The main agent can call all five tools once the session has started. */
    const it = world(on);
    await open($);
    expect([...it.tools].sort()).toEqual(["answer", "end", "retry", "start", "take_over"]);
  });

  test("puts the folder's stored run back into session state", async ($, on) => {
    /** A new session finds the run an earlier one left, for the pane to show. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it);
    await openAnew($, it);
    expect(it.run?.id).toBe(id);
  });

  test("leaves another folder's run out of session state", async ($, on) => {
    /** A session only ever shows the run of its own project folder. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    await started($, it);
    await openAnew($, it, OTHER_PROJECT);
    expect(it.run).toBeUndefined();
  });

  test("refuses /run before the session has started", async ($, on) => {
    world(on);
    expect(await type($, "quick")).toContain("not started");
  });

  test("refuses a tool call before the session has started", async ($, on) => {
    world(on);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining("not started") });
  });

  test("a problem in the keybindings is a toast when the session starts", async ($, on) => {
    const it = world(on, configWith((c) => {
      c.keybindings = { "pane.togle": "ctrl+q" };
    }));
    await open($);
    await settle($);
    expect(it.toasts).toEqual([expect.stringMatching(/pane\.togle/)]);
  });
});

describe("starting a run with /run", () => {
  test("starts the state machine's first station", async ($, on) => {
    /** The slash command starts a run of the state machine it names. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await type($, "quick");
    expect(it.sessions[0]?.prompt).toContain("build-it");
  });

  test("gives the run its inputs", async ($, on) => {
    /** An input=value pair reaches the station's session as that input. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await type($, "full ticket=42");
    expect(it.sessions[0]?.variables["HARNESS_INPUT_TICKET"]).toBe("42");
  });

  for (const quote of ['"', "'"]) {
    test(`keeps a value in ${quote} quotes together`, async ($, on) => {
      /** A quoted value may hold spaces, and the quotes are not part of it. */
      const it = world(on);
      it.scripts.push(works());
      await open($);
      await type($, `full ticket=42 note=${quote}two words${quote}`);
      expect(it.sessions[0]?.variables["HARNESS_INPUT_NOTE"]).toBe("two words");
    });
  }

  test("keeps an equals sign inside a value", async ($, on) => {
    /** Only the first equals sign parts an input's name from its value. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await type($, "full ticket=a=b");
    expect(it.sessions[0]?.variables["HARNESS_INPUT_TICKET"]).toBe("a=b");
  });

  test("accepts an empty value for an input", async ($, on) => {
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await type($, "full ticket=42 note=");
    expect(it.sessions[0]?.variables["HARNESS_INPUT_NOTE"]).toBe("");
  });

  test("prints the run's id", async ($, on) => {
    /** The user is told which run they started. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    const printed = await type($, "quick");
    expect(printed).toContain(it.run?.id ?? "no run");
  });

  for (const [problem, typed, part] of [
    ["a word that is no input=value pair", "full 42", "42"],
    ["a pair with no input name", "full =42", "=42"],
    ["an input given twice", "full ticket=1 ticket=2", "ticket"],
    ["a quote that is never closed", 'full ticket="42', "42"],
    ["a single quote that is never closed", "full ticket='42", "42"],
  ] as const) {
    test(`refuses ${problem}`, async ($, on) => {
      /** A command that can't be read is refused, naming the part at fault. */
      world(on);
      await open($);
      expect(await type($, typed)).toContain(part);
    });

    test(`starts no session for ${problem}`, async ($, on) => {
      const it = world(on);
      await open($);
      await type($, typed);
      expect(it.sessions).toHaveLength(0);
    });
  }

  test("lists the state machines when none is named", async ($, on) => {
    /** A bare /run tells the user what they can start. */
    world(on);
    await open($);
    expect(await type($, "")).toMatch(/full.*quick.*once/s);
  });

  test("gives the start the branch named", async ($, on) => {
    /** With worktrees off the refusal names the branch, which shows it got there. */
    world(on);
    await open($);
    expect(await type($, "quick --branch login")).toMatch(/"login".*worktrees are off/);
  });

  test("prints why a run was refused", async ($, on) => {
    /** A refusal from the engine reaches the user who typed the command. */
    world(on);
    await open($);
    expect(await type($, "full")).toContain("ticket");
  });
});

describe("starting a run with the start tool", () => {
  test("returns the run's id", async ($, on) => {
    const it = world(on);
    it.scripts.push(works());
    await open($);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply.text).toContain(it.run?.id ?? "no run");
  });

  test("returns while its station still works", async ($, on) => {
    /** The tool does not wait for the run, so the session stays usable. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await call($, "start", { machine: "quick" });
    expect(it.run?.status).toBe("running");
  });

  test("gives the run its inputs", async ($, on) => {
    /** The tool's inputs reach the station's session by name. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await started($, it, "full", { ticket: "42" });
    expect(it.sessions[0]?.variables["HARNESS_INPUT_TICKET"]).toBe("42");
  });

  test("gives the start the branch named", async ($, on) => {
    /** The main agent can name a branch too. */
    world(on);
    await open($);
    const reply = await call($, "start", { machine: "quick", branch: "login" });
    expect(reply).toEqual({ failed: true, text: expect.stringMatching(/login.*worktrees are off/) });
  });

  test("refuses a run without a required input", async ($, on) => {
    /** A missing required input is named. */
    world(on);
    await open($);
    const reply = await call($, "start", { machine: "full", inputs: {} });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining("ticket") });
  });

  test("starts no station when a required input is missing", async ($, on) => {
    const it = world(on);
    await open($);
    await call($, "start", { machine: "full", inputs: {} });
    expect(it.sessions).toHaveLength(0);
  });

  test("refuses an input the state machine does not declare", async ($, on) => {
    /** An undeclared input is named. */
    world(on);
    await open($);
    const reply = await call($, "start", { machine: "quick", inputs: { colour: "red" } });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining("colour") });
  });

  test("starts no station for an undeclared input", async ($, on) => {
    const it = world(on);
    await open($);
    await call($, "start", { machine: "quick", inputs: { colour: "red" } });
    expect(it.sessions).toHaveLength(0);
  });

  test("refuses a second run while one works", async ($, on) => {
    /** A folder has at most one unfinished run, and the refusal names it. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    const id = await started($, it);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining(id) });
  });

  test("starts no second session while a run works", async ($, on) => {
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await started($, it);
    await call($, "start", { machine: "quick" });
    expect(it.sessions).toHaveLength(1);
  });

  test("refuses a second run while one is halted", async ($, on) => {
    /** A run waiting for an answer is unfinished too. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining(id) });
  });

  test("refuses a run when an earlier session left one unfinished", async ($, on) => {
    /** The stored run outlives the session that started it. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it);
    await openAnew($, it);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining(id) });
  });

  test("starts a run when another folder has one unfinished", async ($, on) => {
    /** Each project folder has its own run. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"), works());
    await open($);
    await started($, it);
    await openAnew($, it, OTHER_PROJECT);
    await started($, it);
    expect(it.run?.status).toBe("running");
  });

  test("starts a new run once the last one ended", async ($, on) => {
    /** An ended run does not hold the folder. */
    const it = world(on);
    it.scripts.push(passes(), works());
    await open($);
    const first = await started($, it);
    const second = await started($, it);
    expect(second).not.toBe(first);
  });
});

describe("a config with problems", () => {
  test("returns every problem to whoever started the run", async ($, on) => {
    /** All problems come back at once. */
    const broken = configWith((config) => {
      config.stations.build.runner = "robot";
      config.stateMachines.full.stations.build.next.pass = "nowhere";
    });
    world(on, broken);
    await open($);
    const reply = await call($, "start", { machine: "full", inputs: { ticket: "42" } });
    expect(reply).toEqual({ failed: true, text: expect.stringMatching(/robot.*nowhere|nowhere.*robot/s) });
  });

  test("starts no station when the config has problems", async ($, on) => {
    const broken = configWith((config) => {
      config.stations.build.runner = "robot";
      config.stateMachines.full.stations.build.next.pass = "nowhere";
    });
    const it = world(on, broken);
    await open($);
    await call($, "start", { machine: "full", inputs: { ticket: "42" } });
    expect(it.sessions).toHaveLength(0);
  });

  test("names the file a problem is in", async ($, on) => {
    /** The user is told which config file to fix. */
    world(on, "{ not json");
    await open($);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining(CONFIG) });
  });

  test("says where it looked for a missing config", async ($, on) => {
    /** Without a config file, the answer names the path to create. */
    const it = world(on);
    it.files.clear();
    await open($);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining(CONFIG) });
  });

  test("reports a non-ENOENT error when reading the config fails", async ($, on) => {
    const it = world(on);
    it.readErrors.set(CONFIG, "EACCES: permission denied");
    await open($);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining("EACCES") });
  });

  test("refuses to start when HOME is not set and HARNESS_CONFIG is unset", async ($, on) => {
    const it = world(on);
    delete it.variables["HOME"];
    await open($);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining("HOME") });
  });

  test("lists the state machines when the name does not exist", async ($, on) => {
    /** A wrong name gets back every name that would have worked. */
    world(on);
    await open($);
    const reply = await call($, "start", { machine: "huge" });
    expect(reply).toEqual({ failed: true, text: expect.stringMatching(/full.*quick.*once/s) });
  });

  test("refuses a station whose runner is not installed", async ($, on) => {
    /** A missing claude command is found before the run starts. */
    const it = world(on);
    it.claudeInstalled = false;
    await open($);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining("not installed") });
  });

  test("refuses a version control module the harness lacks, naming the ones it has", async ($, on) => {
    /** The mod offers every module in the version control table. */
    const broken = configWith((config) => {
      config.stateMachines.quick.validators = { checks: { ci: "gitlab" } };
    });
    world(on, broken);
    await open($);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply).toEqual({ failed: true, text: expect.stringMatching(/gitlab.*github/s) });
  });

  test("reads the config HARNESS_CONFIG names", async ($, on) => {
    /** The variable overrides the default path. */
    const it = world(on, "{ not json");
    it.files.set("/etc/harness.json", JSON.stringify(globalConfig()));
    it.variables["HARNESS_CONFIG"] = "/etc/harness.json";
    it.scripts.push(works());
    await open($);
    await started($, it);
    expect(it.run?.machine.name).toBe("quick");
  });

  test("reads the repo config in the project folder", async ($, on) => {
    /** The project folder's own validators are part of the run. */
    const it = world(on);
    const validators = { tests: { command: "npm test" } };
    it.files.set(`${PROJECT}/.harness/config.json`, JSON.stringify({ validators }));
    it.scripts.push(works());
    await open($);
    await started($, it);
    expect(it.run?.machine.validators).toEqual(validators);
  });
});

describe("running stations", () => {
  test("runs each station's session in the project folder", async ($, on) => {
    /** A station works on the folder the session started in. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await started($, it);
    expect(it.sessions[0]?.folder).toBe(PROJECT);
  });

  test("gives a session the runner's settings from the config", async ($, on) => {
    /** The user's own allow rules reach the claude command line. */
    const config = configWith((c) => {
      c.runners.claude.allow = ["Bash(make test)"];
    });
    const it = world(on, config);
    it.scripts.push(works());
    await open($);
    await started($, it);
    expect(valuesOf(it.sessions[0], "--allowedTools")).toContain("Bash(make test)");
  });

  test("goes on to the next station without being asked", async ($, on) => {
    /** A pass moves the run on while the chat does something else. */
    const it = world(on);
    it.scripts.push(passes(), works());
    await open($);
    await started($, it, "full", { ticket: "42" });
    expect(it.sessions[1]?.prompt).toContain("review-it");
  });

  test("reads a report that arrives in broken pieces", async ($, on) => {
    /** A line of output may be split anywhere, or share a piece with another. */
    const it = world(on);
    const whole = passes().pieces.join("");
    it.scripts.push({ pieces: [whole.slice(0, 30), whole.slice(30, 200), whole.slice(200)], exit: 0 });
    await open($);
    await started($, it);
    expect(it.run?.outcome).toBe("pass");
  });

  test("reads a report whose last line has no line break", async ($, on) => {
    /** The last line counts even when nothing ends it. */
    const it = world(on);
    it.scripts.push({ pieces: [passes().pieces.join("").trimEnd()], exit: 0 });
    await open($);
    await started($, it);
    expect(it.run?.outcome).toBe("pass");
  });

  test("hides a variable of the user's that names an input the run was not given", async ($, on) => {
    /** A child never mistakes an inherited variable for the run's input. */
    const it = world(on);
    it.variables["HARNESS_INPUT_NOTE"] = "from the user's shell";
    it.scripts.push(works());
    await open($);
    await started($, it, "full", { ticket: "42" });
    expect(it.sessions[0]?.variables["HARNESS_INPUT_NOTE"]).toBeUndefined();
  });

  test("keeps session state at the station the run is in", async ($, on) => {
    /** The pane sees every transition as it happens. */
    const it = world(on);
    it.scripts.push(passes(), works());
    await open($);
    await started($, it, "full", { ticket: "42" });
    expect(it.run?.stations).toEqual({ build: "pass", review: "running" });
  });

  test("stores every transition for a later session", async ($, on) => {
    /** A new session finds the run where it stood, not where it started. */
    const it = world(on);
    it.scripts.push(passes(), asks("Keep it?", "s2"));
    await open($);
    await started($, it, "full", { ticket: "42" });
    await openAnew($, it);
    expect(it.run?.stations).toEqual({ build: "pass", review: "halt" });
  });

  test("sends the main agent nothing while the run moves", async ($, on) => {
    /** Only a halt or an end is worth a turn. */
    const it = world(on);
    it.scripts.push(passes(), works());
    await open($);
    await started($, it, "full", { ticket: "42" });
    expect(it.messages).toHaveLength(0);
  });
});

describe("a run that halts", () => {
  test("tells the main agent the station and the question", async ($, on) => {
    /** The agent can put the station's question to the user. */
    const it = world(on);
    it.scripts.push(asks("Keep the old endpoint?"));
    await open($);
    await started($, it);
    expect(it.messages).toEqual([expect.stringMatching(/build.*Keep the old endpoint\?/s)]);
  });

  test("names the answer tool when a run halts", async ($, on) => {
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    await started($, it);
    expect(it.messages[0]).toContain("mcp__harness__answer");
  });

  test("names the run id when a run halts", async ($, on) => {
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it);
    expect(it.messages[0]).toContain(id);
  });
});

describe("answering a halted run", () => {
  test("resumes the session that asked", async ($, on) => {
    /** The station goes on with what it already knew. */
    const it = world(on);
    it.scripts.push(asks("Keep it?", "s7"), works());
    await open($);
    const id = await started($, it);
    await call($, "answer", { run: id, answer: "Yes, keep it" });
    expect(valuesOf(it.sessions[1], "--resume")).toEqual(["s7"]);
  });

  test("passes the user's answer into the resumed session", async ($, on) => {
    const it = world(on);
    it.scripts.push(asks("Keep it?", "s7"), works());
    await open($);
    const id = await started($, it);
    await call($, "answer", { run: id, answer: "Yes, keep it" });
    expect(it.sessions[1]?.prompt).toContain("Yes, keep it");
  });

  test("accepts the answer to a halted run", async ($, on) => {
    const it = world(on);
    it.scripts.push(asks("Keep it?"), works());
    await open($);
    const id = await started($, it);
    const reply = await call($, "answer", { run: id, answer: "Yes" });
    expect(reply.failed).toBe(false);
  });

  test("returns while the station works again", async ($, on) => {
    /** The answer tool does not wait for the run either. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"), works());
    await open($);
    const id = await started($, it);
    await call($, "answer", { run: id, answer: "Yes" });
    expect(it.run?.status).toBe("running");
  });

  test("answers a run an earlier session left halted", async ($, on) => {
    /** A halt survives the session it happened in. */
    const it = world(on);
    it.scripts.push(asks("Keep it?", "s7"), works());
    await open($);
    const id = await started($, it);
    await openAnew($, it);
    await call($, "answer", { run: id, answer: "Yes" });
    expect(valuesOf(it.sessions[1], "--resume")).toEqual(["s7"]);
  });

  test("uses a rule added to the config while the run was halted", async ($, on) => {
    /** Runner settings are read again at every answer (ADR-0027). */
    const it = world(on);
    it.scripts.push(asks("Keep it?"), works());
    await open($);
    const id = await started($, it);
    const changed = configWith((config) => {
      config.runners.claude.allow = ["Bash(make deploy)"];
    });
    it.files.set(CONFIG, JSON.stringify(changed));
    await call($, "answer", { run: id, answer: "Yes" });
    expect(valuesOf(it.sessions[1], "--allowedTools")).toContain("Bash(make deploy)");
  });

  test("returns the problems of a config that broke meanwhile", async ($, on) => {
    /** A broken config refuses the answer. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it);
    it.files.set(CONFIG, "{ not json");
    const reply = await call($, "answer", { run: id, answer: "Yes" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining(CONFIG) });
  });

  test("starts no session when the config broke meanwhile", async ($, on) => {
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it);
    it.files.set(CONFIG, "{ not json");
    await call($, "answer", { run: id, answer: "Yes" });
    expect(it.sessions).toHaveLength(1);
  });

  test("keeps the run halted when the config broke meanwhile", async ($, on) => {
    /** The user can fix the config and answer again. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it);
    it.files.set(CONFIG, "{ not json");
    await call($, "answer", { run: id, answer: "Yes" });
    expect(it.run?.status).toBe("halted");
  });

  test("refuses an answer to a run that does not exist", async ($, on) => {
    /** An unknown id is named back. */
    world(on);
    await open($);
    const reply = await call($, "answer", { run: "no-such-run", answer: "Yes" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining("no-such-run") });
  });

  test("refuses an answer to a run that is working", async ($, on) => {
    /** A run that asked nothing takes no answer. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    const id = await started($, it);
    const reply = await call($, "answer", { run: id, answer: "Yes" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining(id) });
  });

  test("tells the main agent when the run halts again", async ($, on) => {
    /** Every halt gets its own message. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"), asks("And the tests?"));
    await open($);
    const id = await started($, it);
    await call($, "answer", { run: id, answer: "Yes" });
    expect(it.messages).toEqual([expect.stringContaining("Keep it?"), expect.stringContaining("And the tests?")]);
  });
});

describe("a run that ends", () => {
  test("tells the main agent it passed", async ($, on) => {
    /** A run that ends on its own is reported once, with its outcome. */
    const it = world(on);
    it.scripts.push(passes());
    await open($);
    await started($, it);
    expect(it.messages).toEqual([expect.stringContaining("pass")]);
  });

  test("tells the main agent it failed", async ($, on) => {
    /** A station's fail with nowhere to go ends the run as a fail. */
    const it = world(on);
    it.scripts.push(fails());
    await open($);
    await started($, it);
    expect(it.messages).toEqual([expect.stringContaining("fail")]);
  });

  test("lists every denied call under its station", async ($, on) => {
    /** The user learns which rules to add, and for which station. */
    const it = world(on);
    it.scripts.push(
      passes("s1", [["Bash", { command: "npm publish" }]]),
      passes("s2", [["WebFetch", { url: "https://example.com/docs" }]]),
    );
    await open($);
    await started($, it, "full", { ticket: "42" });
    expect(it.messages.at(-1)).toMatch(/build.*npm publish.*review.*https:\/\/example\.com\/docs/s);
  });

  test("formats a denied call without a target as the tool name alone", async ($, on) => {
    const it = world(on);
    it.scripts.push(passes("s1", [["WebSearch", {}]]));
    await open($);
    await started($, it);
    expect(it.messages.at(-1)).toMatch(/- WebSearch(?:\n|$)/);
  });

  test("keeps the denied calls of a station's earlier visits", async ($, on) => {
    /** A call refused before a halt is still in the last message. */
    const it = world(on);
    it.scripts.push(asks("Keep it?", "s1", [["Bash", { command: "npm publish" }]]), passes("s1"));
    await open($);
    const id = await started($, it);
    await call($, "answer", { run: id, answer: "Yes" });
    expect(it.messages.at(-1)).toContain("npm publish");
  });

  test("lists a call denied on two visits once", async ($, on) => {
    /** One rule to add is one line to read. */
    const it = world(on);
    const denied: [string, Json][] = [["Bash", { command: "npm publish" }]];
    it.scripts.push(asks("Keep it?", "s1", denied), passes("s1", denied));
    await open($);
    const id = await started($, it);
    await call($, "answer", { run: id, answer: "Yes" });
    expect(it.run?.denied).toEqual({ build: [{ tool: "Bash", target: "npm publish" }] });
  });

  test("says when the visit limit ended a run", async ($, on) => {
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it, "once");
    await call($, "answer", { run: id, answer: "Yes" });
    expect(it.messages.at(-1)).toContain("visit limit");
  });

  test("offers no answer to a run its visit limit ended", async ($, on) => {
    /** A run over its visit limit is over, whatever its outcome is called. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it, "once");
    await call($, "answer", { run: id, answer: "Yes" });
    expect(it.messages.at(-1)).not.toContain("mcp__harness__answer");
  });

  test("tells the main agent when the run broke because it could not be saved", async ($, on) => {
    /** A run that dies for lack of storage does not die in silence. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"), passes());
    await open($);
    const id = await started($, it);
    it.onSession = () => {
      it.storeBroken = "the disk is full";
    };
    await call($, "answer", { run: id, answer: "Yes" });
    expect(it.messages.at(-1)).toContain("the disk is full");
  });
});

describe("ending a run with the end tool", () => {
  test("accepts ending a working run", async ($, on) => {
    const it = world(on);
    it.scripts.push(works());
    await open($);
    const id = await started($, it);
    const reply = await call($, "end", { run: id });
    expect(reply.failed).toBe(false);
  });

  test("stops the station's session", async ($, on) => {
    /** Nothing of the run goes on working after it was ended. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    const id = await started($, it);
    await call($, "end", { run: id });
    expect(it.sessions[0]?.stopped).toBe(true);
  });

  test("tells the main agent a working run was stopped", async ($, on) => {
    /** The one message every end gets comes here too, once. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    const id = await started($, it);
    await call($, "end", { run: id });
    expect(it.messages).toEqual([expect.stringContaining("stopped")]);
  });

  test("tells the main agent a halted run was stopped", async ($, on) => {
    /** Ending a halted run is reported after its halt was. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it);
    await call($, "end", { run: id });
    expect(it.messages).toEqual([expect.stringContaining("Keep it?"), expect.stringContaining("stopped")]);
  });

  test("lists the denied calls of a stopped run", async ($, on) => {
    /** A run the user ended reports its denied calls like any other. */
    const it = world(on);
    it.scripts.push(asks("Keep it?", "s1", [["Bash", { command: "npm publish" }]]));
    await open($);
    const id = await started($, it);
    await call($, "end", { run: id });
    expect(it.messages.at(-1)).toContain("npm publish");
  });

  test("frees the folder for a new run", async ($, on) => {
    /** A stopped run no longer counts as unfinished. */
    const it = world(on);
    it.scripts.push(works(), works());
    await open($);
    const first = await started($, it);
    await call($, "end", { run: first });
    expect(await started($, it)).not.toBe(first);
  });

  test("refuses a run that does not exist", async ($, on) => {
    /** An unknown id is named back. */
    world(on);
    await open($);
    const reply = await call($, "end", { run: "no-such-run" });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining("no-such-run") });
  });

  test("refuses a run that has already ended", async ($, on) => {
    /** A run ends once. */
    const it = world(on);
    it.scripts.push(passes());
    await open($);
    const id = await started($, it);
    const reply = await call($, "end", { run: id });
    expect(reply).toEqual({ failed: true, text: expect.stringContaining(id) });
  });

  test("sends no second message when ending a run that has already ended", async ($, on) => {
    const it = world(on);
    it.scripts.push(passes());
    await open($);
    const id = await started($, it);
    await call($, "end", { run: id });
    expect(it.messages).toHaveLength(1);
  });

  test("ends a run an earlier session left paused", async ($, on) => {
    /** The user can give up on a paused run after a restart too. */
    const it = world(on);
    it.scripts.push(cannotStart());
    await open($);
    const id = await started($, it);
    await openAnew($, it);
    await call($, "end", { run: id });
    expect(it.run?.outcome).toBe("stopped");
  });
});

/** Start a run whose question was answered, but whose session was gone by then. */
async function lostSessionRun($: Engine, on: On, ...after: Script[]): Promise<{ it: World; id: string }> {
  const it = world(on);
  it.scripts.push(asks("Keep it?"), sessionGone(), ...after);
  await open($);
  const id = await started($, it);
  await call($, "answer", { run: id, answer: "Yes" });
  return { it, id };
}

describe("a run that pauses on a problem", () => {
  test("names the station", async ($, on) => {
    /** The main agent learns where the run stands. */
    const it = world(on);
    it.scripts.push(cannotStart());
    await open($);
    await started($, it);
    expect(it.messages.at(-1)).toContain('"build"');
  });

  test("says the session could not start when that broke", async ($, on) => {
    /** The main agent learns which step to look into. */
    const it = world(on);
    it.scripts.push(cannotStart());
    await open($);
    await started($, it);
    expect(it.messages.at(-1)).toMatch(/starting the session/i);
  });

  test("says the session could not be resumed when that broke", async ($, on) => {
    /** A lost session reads differently from one that never started. */
    const { it } = await lostSessionRun($, on);
    expect(it.messages.at(-1)).toMatch(/resuming the session/i);
  });

  test("holds what was printed", async ($, on) => {
    /** The main agent gets the problem itself, not only that there is one. */
    const it = world(on);
    it.scripts.push(cannotStart());
    await open($);
    await started($, it);
    expect(it.messages.at(-1)).toContain(PROBLEM_PRINTED);
  });

  test("says how to retry this run", async ($, on) => {
    /** The message names the retry tool and the run's id. */
    const it = world(on);
    it.scripts.push(cannotStart());
    await open($);
    const id = await started($, it);
    expect(it.messages.at(-1)).toMatch(new RegExp(`mcp__harness__retry.*${id}`));
  });

  test("says the main agent may fix it itself", async ($, on) => {
    /** A practical problem needs nobody's permission. */
    const it = world(on);
    it.scripts.push(cannotStart());
    await open($);
    await started($, it);
    expect(it.messages.at(-1)).toMatch(/fix .*yourself/i);
  });

  test("says to tell the user what was done", async ($, on) => {
    /** The user hears about every fix, asked or not. */
    const it = world(on);
    it.scripts.push(cannotStart());
    await open($);
    await started($, it);
    expect(it.messages.at(-1)).toMatch(/tell the user what you did/i);
  });

  for (const [what, words] of [
    ["changes the spec", /ask the user first.*\bspec\b/is],
    ["changes a project record", /ask the user first.*\brecord\b/is],
    ["is destructive", /ask the user first.*\bdestructive\b/is],
  ] as const) {
    test(`says to ask the user first when the fix ${what}`, async ($, on) => {
      /** Those fixes are the user's to decide. */
      const it = world(on);
      it.scripts.push(cannotStart());
      await open($);
      await started($, it);
      expect(it.messages.at(-1)).toMatch(words);
    });
  }

  test("offers starting over only with the user's agreement when the session is gone", async ($, on) => {
    /** A new session may redo work, so the user has to agree to it (ADR-0008). */
    const { it } = await lostSessionRun($, on);
    expect(it.messages.at(-1)).toMatch(/user (has )?agree[sd]?.*startOver|startOver.*user (has )?agree[sd]?/is);
  });

  test("says to ask the user from the third time in a row", async ($, on) => {
    /** Two fixes that didn't help are enough guessing. */
    const it = world(on);
    it.scripts.push(cannotStart(), cannotStart(), cannotStart());
    await open($);
    const id = await started($, it);
    await call($, "retry", { run: id });
    await call($, "retry", { run: id });
    expect(it.messages.at(-1)).toMatch(/(third time|\b3 times|three times).*ask the user/is);
  });

  test("does not say so the second time", async ($, on) => {
    /** The main agent gets a second try of its own. */
    const it = world(on);
    it.scripts.push(cannotStart(), cannotStart());
    await open($);
    const id = await started($, it);
    await call($, "retry", { run: id });
    expect(it.messages.at(-1)).not.toMatch(/third time|\b3 times|three times/i);
  });
});

describe("retrying a paused run", () => {
  test("carries the run on", async ($, on) => {
    /** The step works this time, so the run goes to its end. */
    const it = world(on);
    it.scripts.push(cannotStart(), passes());
    await open($);
    const id = await started($, it);
    await call($, "retry", { run: id });
    expect(it.run?.outcome).toBe("pass");
  });

  test("still leaves a station's question to the user", async ($, on) => {
    /** A question after a retry comes with the words for a question, not for a problem. */
    const it = world(on);
    it.scripts.push(cannotStart(), asks("Keep it?"));
    await open($);
    const id = await started($, it);
    await call($, "retry", { run: id });
    expect(it.messages.at(-1)).toMatch(/Ask the user, then call mcp__harness__answer/);
  });

  test("resumes the same session unless told to start over", async ($, on) => {
    /** Leaving startOver out never throws a session away. */
    const { it, id } = await lostSessionRun($, on, passes());
    await call($, "retry", { run: id });
    expect(it.sessions[2]?.args).toContain("--resume");
  });

  test("starts a new session when told to start over", async ($, on) => {
    /** The user agreed, so the station begins again. */
    const { it, id } = await lostSessionRun($, on, passes());
    await call($, "retry", { run: id, startOver: true });
    expect([it.sessions.length, it.sessions[2]?.args.includes("--resume")]).toEqual([3, false]);
  });

  test("reads the runner settings from the config again", async ($, on) => {
    /** An allow rule added while the run was paused reaches the session (ADR-0027). */
    const it = world(on);
    it.scripts.push(cannotStart(), passes());
    await open($);
    const id = await started($, it);
    const changed = configWith((config) => {
      config.runners.claude.allow = ["Bash(deploy:*)"];
    });
    it.files.set(CONFIG, JSON.stringify(changed));
    await call($, "retry", { run: id });
    expect(valuesOf(it.sessions[1], "--allowedTools")).toContain("Bash(deploy:*)");
  });

  test("leaves the run paused when the config is broken", async ($, on) => {
    /** The refused retry can be tried again once the config is fixed. */
    const it = world(on);
    it.scripts.push(cannotStart());
    await open($);
    const id = await started($, it);
    it.files.set(CONFIG, "{");
    const reply = await call($, "retry", { run: id });
    expect([reply.failed, it.run?.status]).toEqual([true, "paused"]);
  });

  test("is refused for a run that is not paused", async ($, on) => {
    /** The main agent is told why, rather than getting an answer that nothing happened. */
    const it = world(on);
    it.scripts.push(asks("Keep it?"));
    await open($);
    const id = await started($, it);
    const reply = await call($, "retry", { run: id });
    expect(reply.text).toContain("is paused on a problem");
  });

  test("works on a run an earlier session left paused", async ($, on) => {
    /** A paused run survives a restart of Claude Code. */
    const it = world(on);
    it.scripts.push(cannotStart(), passes());
    await open($);
    const id = await started($, it);
    await openAnew($, it);
    await call($, "retry", { run: id });
    expect(it.run?.outcome).toBe("pass");
  });
});

/** A run whose session gave its id and was working when Claude Code died. */
async function killedMidStation($: Engine, on: On, ...after: Script[]): Promise<{ it: World; id: string }> {
  const it = world(on);
  it.scripts.push(worksAs("s1"), ...after);
  await open($);
  return { it, id: await started($, it) };
}

describe("opening Claude Code after it died mid-station", () => {
  test("resumes the station's session", async ($, on) => {
    /** The session the dead host left is the one that goes on. */
    const { it } = await killedMidStation($, on, passes());
    await openAnew($, it);
    expect(valuesOf(it.sessions[1], "--resume")).toEqual(["s1"]);
  });

  test("carries the run to its end", async ($, on) => {
    /** The run is no longer stuck where it can only be ended. */
    const { it } = await killedMidStation($, on, passes());
    await openAnew($, it);
    expect(it.run?.outcome).toBe("pass");
  });

  test("starts the session while the recovered station still works", async ($, on) => {
    /** The user can chat at once, and does not wait for the station. */
    const { it } = await killedMidStation($, on, worksAs("s1"));
    await openAnew($, it);
    expect([it.sessions.length, it.run?.status]).toEqual([2, "running"]);
  });

  test("uses a rule added to the config while Claude Code was closed", async ($, on) => {
    /** Recovery reads the runner settings again (ADR-0027). */
    const { it } = await killedMidStation($, on, passes());
    const changed = configWith((config) => {
      config.runners.claude.allow = ["Bash(deploy:*)"];
    });
    it.files.set(CONFIG, JSON.stringify(changed));
    await openAnew($, it);
    expect(valuesOf(it.sessions[1], "--allowedTools")).toContain("Bash(deploy:*)");
  });

  test("shows the run as paused when no session id was recorded", async ($, on) => {
    /** The pane offers its buttons for a paused run instead of a timer that never stops. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await started($, it);
    await openAnew($, it);
    expect(it.run?.status).toBe("paused");
  });

  test("tells the main agent when recovery pauses the run", async ($, on) => {
    /** The main agent hears of the problem without anyone asking. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    const id = await started($, it);
    await openAnew($, it);
    expect(it.messages.at(-1)).toContain(`Run ${id} (quick) paused on a problem`);
  });

  test("marks a station's child process with HARNESS_CHILD", async ($, on) => {
    /** A station's headless Claude session can tell it is a child of the harness. */
    const { it } = await killedMidStation($, on, passes());
    expect(it.sessions[0]?.variables["HARNESS_CHILD"]).toBe("1");
  });

  test("skips recovery in a station's own session", async ($, on) => {
    /** A station's headless Claude session loads the mod in the same folder and must not recover its own run. */
    const { it } = await killedMidStation($, on, passes());
    it.variables["HARNESS_CHILD"] = "1";
    await openAnew($, it);
    expect(it.sessions).toHaveLength(1);
  });

  test("still registers tools when recovery cannot save", async ($, on) => {
    /** A broken store during recovery must not leave the session without harness tools. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await started($, it);
    it.tools.length = 0;
    it.storeBroken = "the disk is full";
    await openAnew($, it);
    expect([...it.tools].sort()).toEqual(["answer", "end", "retry", "start", "take_over"]);
  });

  test("still registers commands when recovery cannot save", async ($, on) => {
    /** A broken store during recovery must not leave the session without harness commands. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await started($, it);
    it.commands.length = 0;
    it.storeBroken = "the disk is full";
    await openAnew($, it);
    expect(it.commands).toEqual(["run", "harness"]);
  });

  test("tells the main agent when recovery cannot save", async ($, on) => {
    /** A broken store during recovery is reported to the main agent. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await started($, it);
    it.storeBroken = "the disk is full";
    await openAnew($, it);
    expect(it.messages.at(-1)).toContain("the disk is full");
  });
});

describe("opening Claude Code on a broken config after it died mid-station", () => {
  test("pauses the run", async ($, on) => {
    /** Nothing can resume the session yet, and the run must not look like it works. */
    const { it } = await killedMidStation($, on);
    it.files.set(CONFIG, "{");
    await openAnew($, it);
    expect(it.run?.status).toBe("paused");
  });

  test("gives the config's problems as the reason", async ($, on) => {
    /** The user learns what to fix. */
    const { it } = await killedMidStation($, on);
    const broken = configWith((config) => {
      config.stations.build.skil = "typo";
    });
    it.files.set(CONFIG, JSON.stringify(broken));
    await openAnew($, it);
    expect(it.run?.problem?.printed).toContain("skil");
  });

  test("resumes the session on a retry once the config is fixed", async ($, on) => {
    /** Fixing the config is enough to carry the run on. */
    const { it, id } = await killedMidStation($, on, passes());
    it.files.set(CONFIG, "{");
    await openAnew($, it);
    it.files.set(CONFIG, JSON.stringify(globalConfig()));
    await call($, "retry", { run: id });
    expect(valuesOf(it.sessions[1], "--resume")).toEqual(["s1"]);
  });
});

// ---------------------------------------------------------------------------
// Owning a run across Claude Code sessions
// ---------------------------------------------------------------------------

const THIS_SESSION: RunOwner = { processId: THIS_PROCESS, startedAt: THIS_START };
const OTHER_SESSION: RunOwner = { processId: 100, startedAt: "Fri Jan  1 09:00:00 2027" };
const FOLDER_KEY = `folder:${PROJECT}`;
const ANOTHER_OWNS = /another session owns/i;
const TAKE_OVER_FIRST = /take the run over/i;

function putRun(it: World, run: RunSnapshot): void {
  const version = (it.store.get(FOLDER_KEY)?.version ?? 0) + 1;
  it.store.set(FOLDER_KEY, { value: JSON.parse(JSON.stringify(run)), version });
}

const storedRun = (it: World): RunSnapshot | undefined => it.store.get(FOLDER_KEY)?.value as RunSnapshot | undefined;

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
        ? { station: "build", step: "start", printed: PROBLEM_PRINTED, timesInARow: 1 }
        : undefined,
    outcome: undefined,
    session: { id: "s1", runner: "claude", model: "opus" },
    folder: { path: "/work/shop", worktree: undefined },
    entry: { rerun: false, message: undefined },
    result: undefined,
    hookFailures: {},
    parts: {},
    denied: {},
    ...changes,
  };
}

async function openBesideOwner($: Engine, on: On, run: RunSnapshot, env: Record<string, string> = {}): Promise<World> {
  const it = world(on);
  Object.assign(it.variables, env);
  it.processes.started.set(OTHER_SESSION.processId, OTHER_SESSION.startedAt);
  putRun(it, run);
  await open($);
  await settle($);
  return it;
}

async function openThenOwnerGoes($: Engine, on: On, run: RunSnapshot): Promise<World> {
  const it = await openBesideOwner($, on, run);
  it.processes.started.delete(OTHER_SESSION.processId);
  return it;
}

describe("owning a run in Claude Code", () => {
  test("stores this session's process with a run it starts", async ($, on) => {
    /** Another session can look the process up. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    await call($, "start", { machine: "quick" });
    expect(storedRun(it)?.owner).toEqual(THIS_SESSION);
  });

  test("starts no second agent on a station another session works on", async ($, on) => {
    /** A running station owned by another live session is left alone. */
    const it = await openBesideOwner($, on, othersRun("running"));
    expect(it.sessions).toHaveLength(0);
  });

  test("knows the owner from a session in another time zone", async ($, on) => {
    /** A start time reads the same whatever zone a session is set to. */
    const it = await openBesideOwner($, on, othersRun("running"), { TZ: "Europe/Stockholm" });
    expect(it.sessions).toHaveLength(0);
  });

  test("knows the owner from a session in another language", async ($, on) => {
    /** A start time reads the same whatever language a session is set to. */
    const it = await openBesideOwner($, on, othersRun("running"), { LANG: "sv_SE.UTF-8" });
    expect(it.sessions).toHaveLength(0);
  });

  test("leaves the run alone when processes can't be looked up", async ($, on) => {
    /** A run that may be owned counts as owned. */
    const it = world(on);
    it.processes.started.set(OTHER_SESSION.processId, OTHER_SESSION.startedAt);
    it.processes.broken = true;
    putRun(it, othersRun("running"));
    await open($);
    await settle($);
    expect(it.sessions).toHaveLength(0);
  });

  test("takes over when another process has the owner's id", async ($, on) => {
    /** The same id with another start time is another process. */
    const it = world(on);
    it.processes.started.set(OTHER_SESSION.processId, "Fri Jan  1 15:30:00 2027");
    putRun(it, othersRun("halted"));
    await open($);
    await settle($);
    expect(storedRun(it)?.owner).toEqual(THIS_SESSION);
  });

  test("leaves a run alone that another session stored a moment earlier", async ($, on) => {
    /** The store refuses the second of two sessions that start at once. */
    const it = world(on);
    it.processes.started.set(OTHER_SESSION.processId, OTHER_SESSION.startedAt);
    await open($);
    it.beforeStoreSet = () => {
      it.beforeStoreSet = () => {};
      putRun(it, othersRun("running"));
    };
    await call($, "start", { machine: "quick" });
    expect(storedRun(it)?.id).toBe("run-1");
  });

  test("refuses to start a run when its own process can't be found", async ($, on) => {
    /** The refusal says why. */
    const it = world(on);
    it.processes.broken = true;
    await open($);
    expect((await call($, "start", { machine: "quick" })).text).toMatch(/could not be identified/i);
  });
});

/** Call one of the mod's tools and give back its result as Claude Code receives it. */
async function resultOf($: Engine, tool: string, input: Json): Promise<unknown> {
  const answer = (await $.tool.call({ tool: `mcp__harness__${tool}`, ...input })) as Json;
  await settle($);
  return answer["result"];
}

describe("what the harness tools reply", () => {
  test("start replies with a text holding the run's id", async ($, on) => {
    /** The main agent reads which run it started. */
    const it = world(on);
    it.scripts.push(works());
    await open($);
    const result = await resultOf($, "start", { machine: "quick" });
    expect(result).toEqual(expect.stringContaining(it.run?.id ?? "no run"));
  });

  for (const [tool, done, script, input] of [
    ["answer", "answered", asks("Keep it?"), { answer: "yes" }],
    ["retry", "retried", cannotStart(), {}],
    ["end", "ended", works(), {}],
  ] as const) {
    test(`${tool} replies with a text saying which run it ${done}`, async ($, on) => {
      /** The main agent reads what was done to which run. */
      const it = world(on);
      it.scripts.push(script);
      await open($);
      const run = await started($, it);
      const result = await resultOf($, tool, { run, ...input });
      expect(result).toEqual(expect.stringMatching(new RegExp(`${done} run ${run}`, "i")));
    });
  }

  test("take_over replies with a text holding the run's id, status and station", async ($, on) => {
    /** The main agent reads where the run it took over stands. */
    await openThenOwnerGoes($, on, othersRun("halted"));
    const result = await resultOf($, "take_over", { run: "run-1" });
    for (const part of ["run-1", "halted", "build"]) expect(result).toEqual(expect.stringContaining(part));
  });

  for (const [status, waitsOn] of [["halted", "Keep it?"], ["paused", PROBLEM_PRINTED]] as const) {
    test(`take_over puts what a ${status} run waits on in its text`, async ($, on) => {
      /** The question or problem is part of the text reply. */
      await openThenOwnerGoes($, on, othersRun(status));
      const result = await resultOf($, "take_over", { run: "run-1" });
      expect(result).toEqual(expect.stringContaining(waitsOn));
    });
  }
});

const OWNED_TOOLS = [
  ["start", "running", { machine: "quick" }],
  ["answer", "halted", { run: "run-1", answer: "yes" }],
  ["retry", "paused", { run: "run-1" }],
  ["end", "running", { run: "run-1" }],
] as const;

describe("the main agent's tools on a run this session does not own", () => {
  for (const [tool, status, input] of OWNED_TOOLS) {
    test(`${tool} says another session owns the run`, async ($, on) => {
      await openBesideOwner($, on, othersRun(status));
      expect((await call($, tool, input)).text).toMatch(ANOTHER_OWNS);
    });

    test(`${tool} says to take the run over once the owner is gone`, async ($, on) => {
      await openThenOwnerGoes($, on, othersRun(status));
      expect((await call($, tool, input)).text).toMatch(TAKE_OVER_FIRST);
    });
  }

  for (const [tool, status, input] of [
    ["answer", "halted", { run: "run-1", answer: "yes" }],
    ["retry", "paused", { run: "run-1" }],
  ] as const) {
    test(`${tool} reports ownership even when the config file is broken`, async ($, on) => {
      const it = await openBesideOwner($, on, othersRun(status));
      it.files.set(CONFIG, "{");
      expect((await call($, tool, input)).text).toMatch(ANOTHER_OWNS);
    });
  }
});

describe("the take_over tool", () => {
  test("makes this session the owner once the last one is gone", async ($, on) => {
    /** The agent can do what the user's button does. */
    const it = await openThenOwnerGoes($, on, othersRun("halted"));
    await call($, "take_over", { run: "run-1" });
    expect(storedRun(it)?.owner).toEqual(THIS_SESSION);
  });

  for (const [status, waitsOn] of [["halted", "Keep it?"], ["paused", PROBLEM_PRINTED]] as const) {
    test(`tells the agent what a ${status} run waits on`, async ($, on) => {
      /** The agent sees what the user would see in the pane. */
      await openThenOwnerGoes($, on, othersRun(status));
      expect((await call($, "take_over", { run: "run-1" })).text).toContain(waitsOn);
    });
  }

  test("is refused while the owner exists, and says so", async ($, on) => {
    await openBesideOwner($, on, othersRun("halted"));
    expect((await call($, "take_over", { run: "run-1" })).text).toMatch(ANOTHER_OWNS);
  });

  test("is refused to a station's own agent, and says so", async ($, on) => {
    /** A station's session has the mod too, and must never own the run it works for. */
    const it = world(on);
    it.variables["HARNESS_CHILD"] = "1";
    putRun(it, othersRun("running"));
    await open($);
    await settle($);
    expect((await call($, "take_over", { run: "run-1" })).text).toMatch(/station's (own )?(agent|session)/i);
  });

  test("start tool is refused to a station's own agent", async ($, on) => {
    /** A station's session must never start and own a nested run. */
    const it = world(on);
    it.variables["HARNESS_CHILD"] = "1";
    await open($);
    await settle($);
    const reply = await call($, "start", { machine: "quick" });
    expect(reply.failed).toBe(true);
    expect(reply.text).toMatch(/station's (own )?(agent|session)/i);
    expect(it.sessions).toHaveLength(0);
  });

  test("/run is refused to a station's own agent", async ($, on) => {
    const it = world(on);
    it.variables["HARNESS_CHILD"] = "1";
    await open($);
    await settle($);
    expect(await type($, "quick")).toMatch(/station's (own )?(agent|session)/i);
    expect(it.sessions).toHaveLength(0);
  });
});

import { describe, expect, test } from "claude-code/testing";
import type { Engine } from "claude-code/testing";
import type { On } from "claude-code";
import type { RunSnapshot } from "../../../engine/snapshot.ts";

// ---------------------------------------------------------------------------
// The world beneath the mod: files, storage, session state, the chat, and a
// scripted `claude` command, so no test starts a real session (PCR-0003).
// ---------------------------------------------------------------------------

const PROJECT = "/work/shop";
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
  /** Session state, which a new session starts without. */
  state = new Map<string, { value: unknown; version: number }>();
  claudeInstalled = true;
  /** When set, every write to the mod's store is refused with this reason. */
  storeBroken: string | undefined = undefined;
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
  on("fs.exists", (_, e) => ({ value: it.files.has(e.path) }));
  on("fs.stat", (_, e) => {
    const text = it.files.get(e.path);
    if (text === undefined) return { deny: "ENOENT" };
    return { value: { kind: "file", size: text.length, mtimeMs: 0, isLink: false, version: 1 } };
  });

  on("store.get", (_, e) => {
    const { value, version } = it.store.get(e.key) ?? { value: undefined, version: 0 };
    return { value: e.isVersioned === true ? { value, version } : value };
  });
  on("store.set", (_, e) => {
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
const asks = (question: string, id = "s1", denied: [string, Json][] = []): Script =>
  session({ result: "halt", reason: "needs input", question }, id, denied);
/** A session that works until it is stopped, and never says which session it is. */
const works = (): Script => ({ pieces: [], exit: 0, works: true });
/** A session that gives its id and then works until it is stopped. */
const worksAs = (id = "s1"): Script => ({
  pieces: [`${JSON.stringify({ type: "system", subtype: "init", cwd: PROJECT, session_id: id })}\n`],
  exit: 0,
  works: true,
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

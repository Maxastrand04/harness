import { describe, expect, test } from "claude-code/testing";
import type { Engine } from "claude-code/testing";
import type { On } from "claude-code";
import type { RunSnapshot } from "../../../engine/snapshot.ts";

// ---------------------------------------------------------------------------
// The world beneath the mod, with a scripted `claude` command, so no test
// starts a real session (PCR-0003).
// ---------------------------------------------------------------------------

const PROJECT = "/work/shop";
const HOME = "/home/user";
const CONFIG = `${HOME}/.config/harness/config.json`;
/** A tool only the tests call, whose round trip lets the mod's background work move on. */
const PING = "mcp__test__ping";
const PRINTED = "You are not logged in";

type Json = Record<string, unknown>;

/** What one `claude` session prints, and its exit code. */
interface Script {
  readonly lines: readonly Json[] | readonly string[];
  readonly exit: number;
}

class World {
  config = configWith([]);
  /** What each `claude` session does, in the order they start. Without one, a session passes. */
  readonly scripts: Script[] = [];
  /** The arguments of every `claude` session, in order. */
  readonly sessions: (readonly string[])[] = [];
  /** What the mod told the main agent, in order. */
  readonly messages: string[] = [];
  readonly tools: string[] = [];
  readonly store = new Map<string, unknown>();
  state = new Map<string, { value: unknown; version: number }>();

  get run(): RunSnapshot | undefined {
    return this.state.get("run")?.value as RunSnapshot | undefined;
  }

  /** The id of the run, which the test needs to be paused. */
  get pausedRun(): string {
    expect(this.run?.status).toBe("paused");
    return this.run?.id ?? "";
  }

  /** The latest message, which the test needs to be about a paused run. */
  get problemMessage(): string {
    expect(this.run?.status).toBe("paused");
    return this.messages.at(-1) ?? "";
  }
}

/** A config with one made-up station, and these allow rules for its runner. */
function configWith(allow: readonly string[]): string {
  return JSON.stringify({
    runners: { claude: { allow } },
    stations: { build: { skill: "build-it", runner: "claude", model: "opus" } },
    stateMachines: { quick: { start: "build", defaultVisitLimit: 3, stations: { build: {} } } },
  });
}

/** Put a world beneath the mod. */
function world(on: On, ...scripts: Script[]): World {
  const it = new World();
  it.scripts.push(...scripts);

  on("clock.now", () => ({ value: 0 }));
  on("clock.sleep", (_, e, next) => due(e.ms, next.signal));
  on("clock.after", (_, e, next) => due(e.ms, next.signal));
  on("clock.every", (_, e, next) => due(e.ms, next.signal));
  on("tool.call", { tool: PING }, () => ({ result: {} }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => {
    it.tools.push(e.name);
    return { value: { tool: `mcp__harness__${e.name}` } };
  });
  on("prompt.submit", (_, e) => {
    it.messages.push(e.text);
    return { text: e.text };
  });
  on("ui.toast", () => ({ value: undefined }));
  on("ui.open", () => ({ value: { isPlaced: true } }));

  on("env.get", (_, e) => ({ value: e.name === "HOME" ? HOME : undefined }));
  on("fs.read", (_, e) => (e.path === CONFIG ? { value: it.config } : { deny: "ENOENT" }));
  on("fs.exists", (_, e) => ({ value: e.path === CONFIG }));
  on("fs.stat", (_, e) =>
    e.path === CONFIG
      ? { value: { kind: "file", size: it.config.length, mtimeMs: 0, isLink: false, version: 1 } }
      : { deny: "ENOENT" },
  );
  on("store.get", (_, e) => {
    const value = it.store.get(e.key);
    return { value: e.isVersioned === true ? { value, version: 1 } : value };
  });
  on("store.set", (_, e) => {
    it.store.set(e.key, JSON.parse(JSON.stringify(e.value)));
    return { value: undefined };
  });
  on("state.get", (_, e) => ({ value: it.state.get(e.key) ?? { value: undefined, version: 0 } }));
  on("state.set", (_, e) => {
    const version = (it.state.get(e.key)?.version ?? 0) + 1;
    it.state.set(e.key, { value: JSON.parse(JSON.stringify(e.value)), version });
    return { value: { isSet: true, version } };
  });

  on("process.spawn", async function* (_, e) {
    if (e.argv.includes("--version")) {
      yield { stream: "stdout", text: "2.1.0 (Claude Code)\n" };
      return { value: { code: 0, signal: null } };
    }
    it.sessions.push([...e.argv]);
    const { lines, exit } = it.scripts.shift() ?? passes();
    for (const line of lines) {
      yield { stream: "stdout", text: `${typeof line === "string" ? line : JSON.stringify(line)}\n` };
    }
    return { value: { code: exit, signal: null } };
  });
  return it;
}

/** Answer a timer that is due at once, and hold any other until it is cancelled. */
async function due(ms: number, cancelled: AbortSignal): Promise<{ value: undefined }> {
  if (ms > 0) await new Promise<void>((resolve) => cancelled.addEventListener("abort", () => resolve()));
  return { value: undefined };
}

// ---------------------------------------------------------------------------
// What a `claude` session prints
// ---------------------------------------------------------------------------

function session(answer: Json): Script {
  const usual = { type: "result", subtype: "success", is_error: false, api_error_status: null, permission_denials: [] };
  const opening = { type: "system", subtype: "init", cwd: PROJECT, session_id: "s1" };
  const closing = { ...usual, session_id: "s1", result: JSON.stringify(answer), structured_output: answer };
  return { lines: [opening, closing], exit: 0 };
}

const passes = (): Script => session({ result: "pass", reason: "all done", question: null });
const asks = (): Script => session({ result: "halt", reason: "needs input", question: "Keep it?" });
/** A session that never began, so the start step broke. */
const cannotStart = (): Script => ({ lines: [PRINTED], exit: 1 });
/** Claude has no session with the id it was asked to resume. */
const sessionGone = (): Script => ({
  lines: [
    {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      api_error_status: null,
      session_id: "s1",
      startup_failure_reason: "resume_target_not_found",
      errors: ["No conversation found"],
      permission_denials: [],
    },
  ],
  exit: 1,
});

// ---------------------------------------------------------------------------
// Acting on the mod
// ---------------------------------------------------------------------------

/** Let the mod's background work go as far as it can. */
async function settle($: Engine): Promise<void> {
  for (let i = 0; i < 40; i += 1) await $.tool.call({ tool: PING });
}

async function open($: Engine): Promise<void> {
  await $.session.start({ cwd: PROJECT, surface: "terminal", isInteractive: true });
  await settle($);
}

/** Call one of the mod's tools as the main agent does, and say whether it was refused. */
async function call($: Engine, tool: string, input: Json): Promise<{ readonly refused: boolean; readonly text: string }> {
  const reply = (await $.tool.call({ tool: `mcp__harness__${tool}`, ...input })) as Json;
  await settle($);
  const refused = reply["deny"] !== undefined || reply["isError"] === true;
  return { refused, text: JSON.stringify(reply) };
}

/** Open a session and start a run in it, whose sessions play these scripts. */
async function runOf($: Engine, on: On, ...scripts: Script[]): Promise<World> {
  const it = world(on, ...scripts);
  await open($);
  await call($, "start", { machine: "quick" });
  return it;
}

/** A run whose question was answered, but whose session was gone by then. */
async function runWithLostSession($: Engine, on: On, ...after: Script[]): Promise<World> {
  const it = await runOf($, on, asks(), sessionGone(), ...after);
  await call($, "answer", { run: it.run?.id, answer: "Yes" });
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

/** Press a button the pane draws. A missing button fails the test rather than erroring. */
async function press($: Engine, key: string) {
  const pane = await mountPane($);
  expect(await pane.find({ key })).toBeDefined();
  await pane.press({ key });
  await settle($);
  return pane;
}

// ---------------------------------------------------------------------------

describe("the message about a problem", () => {
  test("names the station", async ($, on) => {
    /** The main agent learns where the run stands. */
    const it = await runOf($, on, cannotStart());
    expect(it.problemMessage).toContain('"build"');
  });

  test("says the session could not start when that broke", async ($, on) => {
    /** The main agent learns which step to look into. */
    const it = await runOf($, on, cannotStart());
    expect(it.problemMessage).toMatch(/starting the session/i);
  });

  test("says the session could not be resumed when that broke", async ($, on) => {
    /** A lost session reads differently from one that never started. */
    const it = await runWithLostSession($, on);
    expect(it.problemMessage).toMatch(/resuming the session/i);
  });

  test("holds what was printed", async ($, on) => {
    /** The main agent gets the problem itself, not only that there is one. */
    const it = await runOf($, on, cannotStart());
    expect(it.problemMessage).toContain(PRINTED);
  });

  test("says how to retry this run", async ($, on) => {
    /** The message names the retry tool and the run's id. */
    const it = await runOf($, on, cannotStart());
    expect(it.problemMessage).toMatch(new RegExp(`mcp__harness__retry.*${it.run?.id}`));
  });

  test("says the main agent may fix it itself", async ($, on) => {
    /** A practical problem needs nobody's permission. */
    const it = await runOf($, on, cannotStart());
    expect(it.problemMessage).toMatch(/fix .*yourself/i);
  });

  test("says to tell the user what was done", async ($, on) => {
    /** The user hears about every fix, asked or not. */
    const it = await runOf($, on, cannotStart());
    expect(it.problemMessage).toMatch(/tell the user what you did/i);
  });

  for (const [what, words] of [
    ["changes the spec", /ask the user first.*\bspec\b/is],
    ["changes a project record", /ask the user first.*\brecord\b/is],
    ["is destructive", /ask the user first.*\bdestructive\b/is],
  ] as const) {
    test(`says to ask the user first when the fix ${what}`, async ($, on) => {
      /** Those fixes are the user's to decide. */
      const it = await runOf($, on, cannotStart());
      expect(it.problemMessage).toMatch(words);
    });
  }

  test("offers starting over only with the user's agreement when the session is gone", async ($, on) => {
    /** A new session may redo work, so the user has to agree to it (ADR-0008). */
    const it = await runWithLostSession($, on);
    expect(it.problemMessage).toMatch(/user (has )?agree[sd]?.*startOver|startOver.*user (has )?agree[sd]?/is);
  });

  test("says to ask the user from the third time in a row", async ($, on) => {
    /** Two fixes that didn't help are enough guessing. The message says "third time" or "3 times", then to ask the user. */
    const it = await runOf($, on, cannotStart(), cannotStart(), cannotStart());
    await call($, "retry", { run: it.pausedRun });
    await call($, "retry", { run: it.pausedRun });
    expect(it.problemMessage).toMatch(/(third time|\b3 times|three times).*ask the user/is);
  });

  test("does not say so the second time", async ($, on) => {
    /** The main agent gets a second try of its own. */
    const it = await runOf($, on, cannotStart(), cannotStart());
    await call($, "retry", { run: it.pausedRun });
    expect(it.problemMessage).not.toMatch(/third time|\b3 times|three times/i);
  });
});

describe("retrying with the retry tool", () => {
  test("is registered when the session starts", async ($, on) => {
    /** The main agent can call it once the session has started. */
    const it = world(on);
    await open($);
    expect(it.tools).toContain("retry");
  });

  test("carries the run on", async ($, on) => {
    /** The step works this time, so the run goes to its end. */
    const it = await runOf($, on, cannotStart(), passes());
    await call($, "retry", { run: it.pausedRun });
    expect(it.run?.outcome).toBe("pass");
  });

  test("still leaves a station's question to the user", async ($, on) => {
    /** A question after a retry comes with the words for a question, not for a problem. */
    const it = await runOf($, on, cannotStart(), asks());
    await call($, "retry", { run: it.pausedRun });
    expect(it.messages.at(-1)).toMatch(/Ask the user, then call mcp__harness__answer/);
  });

  test("resumes the same session unless told to start over", async ($, on) => {
    /** Leaving startOver out never throws a session away. */
    const it = await runWithLostSession($, on, passes());
    await call($, "retry", { run: it.pausedRun });
    expect(it.sessions[2]).toContain("--resume");
  });

  test("starts a new session when told to start over", async ($, on) => {
    /** The user agreed, so the station begins again. */
    const it = await runWithLostSession($, on, passes());
    await call($, "retry", { run: it.pausedRun, startOver: true });
    expect([it.sessions.length, it.sessions[2]?.includes("--resume")]).toEqual([3, false]);
  });

  test("reads the runner settings from the config again", async ($, on) => {
    /** An allow rule added while the run was paused reaches the session (ADR-0027). */
    const it = await runOf($, on, cannotStart(), passes());
    const run = it.pausedRun;
    it.config = configWith(["Bash(deploy:*)"]);
    await call($, "retry", { run });
    expect(it.sessions[1]).toContain("Bash(deploy:*)");
  });

  test("leaves the run paused when the config is broken", async ($, on) => {
    /** The refused retry can be tried again once the config is fixed. */
    const it = await runOf($, on, cannotStart());
    const run = it.pausedRun;
    it.config = "{";
    const { refused } = await call($, "retry", { run });
    expect([refused, it.run?.status]).toEqual([true, "paused"]);
  });

  test("is refused for a run that is not paused", async ($, on) => {
    /** The main agent is told why, rather than getting an answer that nothing happened. */
    const it = await runOf($, on, asks());
    const { text } = await call($, "retry", { run: it.run?.id });
    expect(text).toContain("is paused on a problem");
  });

  test("works on a run an earlier session left paused", async ($, on) => {
    /** A paused run survives a restart of Claude Code. */
    const it = await runOf($, on, cannotStart(), passes());
    const run = it.pausedRun;
    it.state = new Map();
    await open($);
    await call($, "retry", { run });
    expect(it.run?.outcome).toBe("pass");
  });
});

describe("ending a paused run with the end tool", () => {
  test("ends a run an earlier session left paused", async ($, on) => {
    /** The user can give up on it after a restart too. */
    const it = await runOf($, on, cannotStart());
    const run = it.pausedRun;
    it.state = new Map();
    await open($);
    await call($, "end", { run });
    expect(it.run?.outcome).toBe("stopped");
  });
});

/** The buttons' keys are `retry`, `start-over` and `end-run`. */
describe("a paused run in the pane", () => {
  test("shows what was printed", async ($, on) => {
    /** The user sees the problem without asking the main agent. */
    await runOf($, on, cannotStart());
    const pane = await mountPane($);
    expect((await pane.find({}))?.text ?? "").toContain(PRINTED);
  });

  test("carries on when the user presses retry", async ($, on) => {
    /** The user can fix the problem and retry without the main agent. */
    const it = await runOf($, on, cannotStart(), passes());
    await press($, "retry");
    expect(it.run?.outcome).toBe("pass");
  });

  test("ends when the user presses end run", async ($, on) => {
    /** The user can give up on the run right there. */
    const it = await runOf($, on, cannotStart());
    await press($, "end-run");
    expect(it.run?.outcome).toBe("stopped");
  });

  test("starts a new session when the user presses start over", async ($, on) => {
    /** Pressing it is the user's agreement. */
    const it = await runWithLostSession($, on, passes());
    await press($, "start-over");
    expect([it.sessions.length, it.sessions[2]?.includes("--resume")]).toEqual([3, false]);
  });

  test("offers no start over when the session never started", async ($, on) => {
    /** A plain retry already starts a new session, so there is nothing to choose. */
    await runOf($, on, cannotStart());
    const pane = await mountPane($);
    expect(await pane.find({ key: "retry" })).toBeDefined();
    expect(await pane.find({ key: "start-over" })).toBeUndefined();
  });

  test("shows why a retry was refused", async ($, on) => {
    /** A press that did nothing says what is in the way. */
    const it = await runOf($, on, cannotStart());
    it.config = "{";
    const pane = await press($, "retry");
    expect((await pane.find({}))?.text ?? "").toContain("JSON");
  });
});

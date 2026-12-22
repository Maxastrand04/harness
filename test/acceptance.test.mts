import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../engine/config.ts";
import type { ConfigProblem, LoadResult } from "../engine/config.ts";
import { UnknownAgentHookError } from "../engine/errors/unknown-agent-hook.ts";
import type { AgentHook, StateMachine } from "../engine/machine.ts";
import { Engine } from "../engine/run.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import { MissingFileError } from "../host/host.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { claudeRunner } from "../runner/claude/claude.ts";
import type { ResumeRequest, Runner, RunnerTable, StationReport, StationRequest } from "../runner/runner.ts";

// ---------------------------------------------------------------------------
// Acceptance tests for #22, agent hooks. The tests that need the real `claude`
// command are in `test/runners/acceptance.test.mts` (PCR-0003). State lives in
// values each test builds, never at module top level (PCR-0002).
// ---------------------------------------------------------------------------

const CONFIG_PATH = "/home/user/.config/harness/config.json";

class FakeHost implements Host {
  readonly files = new Map<string, string>();
  readonly snapshots = new Map<string, RunSnapshot>();

  async readTextFile(path: string): Promise<string> {
    const text = this.files.get(path);
    if (text === undefined) throw new MissingFileError(path);
    return text;
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.id, structuredClone(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return this.snapshots.get(id);
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return [...this.snapshots.values()].find(({ status }) => status !== "ended");
  }

  async sendProgress(): Promise<void> {}

  startProcess(): HostProcess {
    throw new Error("the fake host starts no process");
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }
}

const GUARD: AgentHook = { event: "PreToolUse", matcher: "Edit|Write", command: "guard.py --allow-new" };
const PUSHED: AgentHook = { event: "Stop", command: "check-pushed.sh" };

// ---------------------------------------------------------------------------
// The global config
// ---------------------------------------------------------------------------

type Json = Record<string, any>;

/** A config whose one station, `build`, lists `listed` out of the hooks in `defined`. */
function config(defined: Json, listed: unknown = Object.keys(defined), station: Json = {}): Json {
  return {
    runners: { first: {}, second: {} },
    agentHooks: defined,
    stations: { build: { skill: "build-it", runner: "first", model: "m1", agentHooks: listed, ...station } },
    stateMachines: { main: { start: "build", defaultVisitLimit: 1, stations: { build: {} } } },
  };
}

/** Load a config on two runners. Each one in `refusals` gives that reason for every agent hook. */
async function load(source: Json, refusals: Record<string, string> = {}): Promise<LoadResult> {
  const host = new FakeHost();
  host.files.set(CONFIG_PATH, JSON.stringify(source));
  const runner = (name: string) => (): Runner => ({
    run: () => assert.fail("loading a config starts no session"),
    resume: () => assert.fail("loading a config resumes no session"),
    installed: async () => true,
    agentHookProblem: () => refusals[name],
  });
  const runners: RunnerTable = { first: runner("first"), second: runner("second") };
  return loadConfig({ machine: "main", repoRoot: "/work/repo", host, runners, versionControls: {} });
}

function loadedMachine(result: LoadResult): StateMachine {
  assert.ok(result.ok, `expected the config to load, got ${JSON.stringify(result.ok ? [] : result.problems)}`);
  return result.config.machine;
}

function problems(result: LoadResult): readonly ConfigProblem[] {
  assert.ok(!result.ok, "expected the config to be refused");
  return result.problems;
}

function placed(result: LoadResult): [kind: string, pointer: string][] {
  return problems(result).map(({ kind, pointer }) => [kind, pointer]);
}

describe("agent hooks in the global config", () => {
  test("a station carries the agent hooks it lists", async () => {
    /** The names reach the machine in the order the station lists them. */
    const machine = loadedMachine(await load(config({ guard: GUARD, pushed: PUSHED }, ["pushed", "guard"])));
    assert.deepEqual(machine.stations["build"]?.agentHooks, ["pushed", "guard"]);
  });

  test("the machine carries each agent hook as the config defines it", async () => {
    /** The event, matcher and command arrive unchanged. */
    const machine = loadedMachine(await load(config({ guard: GUARD, pushed: PUSHED })));
    assert.deepEqual(machine.agentHooks, { guard: GUARD, pushed: PUSHED });
  });

  test("a station that names an undefined agent hook is refused", async () => {
    /** The problem points at the name in the station's list. */
    const result = await load(config({ guard: GUARD }, ["guard", "gaurd"]));
    assert.deepEqual(placed(result), [["unknown-agent-hook", "/stations/build/agentHooks/1"]]);
  });

  test("an undefined agent hook's problem names it", async () => {
    /** The user can see which name is misspelled. */
    const [problem] = problems(await load(config({ guard: GUARD }, ["gaurd"])));
    assert.match(problem?.message ?? "", /"gaurd"/);
  });

  test("an agent hook named like a built-in object property is still undefined", async () => {
    /** Only names the config itself defines count. */
    const result = await load(config({ guard: GUARD }, ["toString"]));
    assert.deepEqual(placed(result), [["unknown-agent-hook", "/stations/build/agentHooks/0"]]);
  });

  test("an agent hook the station's runner cannot run is refused", async () => {
    /** The problem points at the hook in the station's list. */
    const result = await load(config({ guard: GUARD }), { first: "no such event" });
    assert.deepEqual(placed(result), [["unsupported-agent-hook", "/stations/build/agentHooks/0"]]);
  });

  test("an agent hook the station's rerun runner cannot run is refused", async () => {
    /** A rerun would otherwise go on without the hook. */
    const result = await load(config({ guard: GUARD }, ["guard"], { rerunRunner: "second" }), { second: "no hooks" });
    assert.deepEqual(placed(result), [["unsupported-agent-hook", "/stations/build/agentHooks/0"]]);
  });

  test("an unsupported agent hook's problem gives the runner's reason", async () => {
    /** Only the runner knows what is wrong with the hook. */
    const [problem] = problems(await load(config({ guard: GUARD }), { first: "it has no event PreTolUse" }));
    assert.match(problem?.message ?? "", /it has no event PreTolUse/);
  });

  test("an agent hook no station lists is not held against the runner", async () => {
    /** A hook meant for another runner may sit unused in the config. */
    const machine = loadedMachine(await load(config({ guard: GUARD }, []), { first: "no hooks" }));
    assert.deepEqual(machine.stations["build"]?.agentHooks, []);
  });
});

describe("an agent hook written wrong", () => {
  const cases: [what: string, source: Json, pointer: string][] = [
    ["with no event", config({ guard: { command: "guard.py" } }), "/agentHooks/guard"],
    ["with no command", config({ guard: { event: "Stop" } }), "/agentHooks/guard"],
    ["with an empty event", config({ guard: { ...GUARD, event: "" } }), "/agentHooks/guard/event"],
    ["with an empty command", config({ guard: { ...GUARD, command: "" } }), "/agentHooks/guard/command"],
    ["with a matcher that is not text", config({ guard: { ...GUARD, matcher: ["Edit"] } }), "/agentHooks/guard/matcher"],
    ["with a key the file does not accept", config({ guard: { ...GUARD, when: "now" } }), "/agentHooks/guard/when"],
    ["that is only a path", config({ guard: "guard.py" }), "/agentHooks/guard"],
    ["as an empty name in a station's list", config({ guard: GUARD }, [""]), "/stations/build/agentHooks/0"],
  ];
  for (const [what, source, pointer] of cases) {
    test(`an agent hook ${what} is refused where it stands`, async () => {
      /** The schema problem points at the value at fault, and there is no other. */
      assert.deepEqual(placed(await load(source)), [["schema", pointer]]);
    });
  }
});

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

/** A machine with one station, `build`, that lists these agent hooks. */
function machineListing(...listed: string[]): StateMachine {
  return {
    name: "main",
    start: "build",
    defaultVisitLimit: 5,
    stations: { build: { skill: "build-it", runner: "first", model: "m1", next: {}, agentHooks: listed } },
    inputs: {},
    validators: {},
    agentHooks: { guard: GUARD, pushed: PUSHED },
  };
}

/** A runner that gives these outcomes in turn, and every request it got. */
function scripted(...outcomes: StationReport["result"][]): {
  readonly runners: RunnerTable;
  readonly requests: (StationRequest | ResumeRequest)[];
} {
  const requests: (StationRequest | ResumeRequest)[] = [];
  const next = async (request: StationRequest | ResumeRequest): Promise<StationReport> => {
    requests.push(request);
    const result = outcomes.shift() ?? assert.fail("the runner ran out of outcomes");
    return { result, reason: "scripted", question: result === "halt" ? "Which?" : undefined, sessionId: "s1", denied: [] };
  };
  const runner: Runner = { run: next, resume: next, installed: async () => true, agentHookProblem: () => undefined };
  return { runners: { first: () => runner }, requests };
}

describe("agent hooks in a run", () => {
  test("a station's session gets the agent hooks the station lists, and no others", async () => {
    /** The runner gets full definitions, since it never sees the config. */
    const { runners, requests } = scripted("pass");
    const engine = new Engine(new FakeHost());
    const run = await engine.start({ machine: machineListing("guard"), inputs: {}, runners, versionControls: {} });
    await run.finished;
    assert.deepEqual(requests[0]?.agentHooks, [GUARD]);
  });

  test("a session gets its agent hooks in the order the station lists them", async () => {
    /** The runner can then pass that order on. */
    const { runners, requests } = scripted("pass");
    const engine = new Engine(new FakeHost());
    const machine = machineListing("pushed", "guard");
    const run = await engine.start({ machine, inputs: {}, runners, versionControls: {} });
    await run.finished;
    assert.deepEqual(requests[0]?.agentHooks, [PUSHED, GUARD]);
  });

  test("a session resumed after a halt gets the same agent hooks", async () => {
    /** An answer never lifts a guard. */
    const { runners, requests } = scripted("halt", "pass");
    const engine = new Engine(new FakeHost());
    const machine = machineListing("guard", "pushed");
    const run = await engine.start({ machine, inputs: {}, runners, versionControls: {} });
    await run.finished;
    const answered = await engine.answer({ id: run.id, answer: "This one.", runners, versionControls: {} });
    await answered.finished;
    assert.deepEqual(requests[1]?.agentHooks, [GUARD, PUSHED]);
  });

  test("a run is refused when a station names an agent hook the machine does not define", async () => {
    /** A missing guard stops the run before any session starts. */
    const { runners } = scripted("pass");
    const engine = new Engine(new FakeHost());
    const start = engine.start({ machine: machineListing("gaurd"), inputs: {}, runners, versionControls: {} });
    await assert.rejects(start, UnknownAgentHookError);
  });
});

// ---------------------------------------------------------------------------
// The Claude runner's answer
// ---------------------------------------------------------------------------

/** What the Claude runner says about a hook on this event. */
function claudeProblem(event: string): string | undefined {
  const runner = claudeRunner({ allow: [], deny: [], extraFolders: [], budget: undefined })(new FakeHost());
  return runner.agentHookProblem({ event, command: "true" });
}

describe("which agent hooks the Claude runner can run", () => {
  for (const event of ["PreToolUse", "PostToolUse", "Stop", "SubagentStop", "SessionStart", "UserPromptSubmit"]) {
    test(`Claude can run an agent hook on ${event}`, () => {
      /** An event Claude Code has gives no problem. */
      assert.equal(claudeProblem(event), undefined);
    });
  }

  for (const event of ["PreTolUse", "preToolUse", "toString"]) {
    test(`Claude cannot run an agent hook on ${event}, and the reason names it`, () => {
      /** Claude Code itself drops an unknown event without a word. */
      assert.match(claudeProblem(event) ?? "", new RegExp(event));
    });
  }
});

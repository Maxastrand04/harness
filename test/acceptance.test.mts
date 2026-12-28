import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import { loadConfig } from "../engine/config.ts";
import { UnknownHarnessHookError } from "../engine/errors/unknown-harness-hook.ts";
import type { HarnessHook, HarnessHookEntry, Outcome, StateMachine, StationDefinition } from "../engine/machine.ts";
import { Engine } from "../engine/run.ts";
import type { RunEnd } from "../engine/run.ts";
import type { RunSnapshot, RunStatus } from "../engine/snapshot.ts";
import { MissingFileError } from "../host/errors/missing-file.ts";
import type { Host, HostProcess, ProcessEnvironment } from "../host/host.ts";
import type { ResumeRequest, RunnerTable, StationReport, StationRequest } from "../runner/runner.ts";
import { runSection } from "../ui/run-section.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

const CONFIG_PATH = "/home/user/.config/harness/config.json";
const TESTS = "npm test";

/** Let everything that can move on without outside help do so. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await turn();
}

/** One shell command the fake host ran. */
interface Started {
  readonly command: string;
  readonly variables: Readonly<Record<string, string | undefined>>;
  /** The run statuses saved before the command started. */
  readonly savedBefore: readonly RunStatus[];
  stopped: boolean;
  /** Let a held command exit 0. */
  release(): void;
}

class FakeHost implements Host {
  /** Every shell command and session, in the order they started. */
  readonly log: string[] = [];
  readonly started: Started[] = [];
  /** What a command exits with, one per time it runs, the last one repeating. One with no entry exits 0. */
  readonly exits = new Map<string, number[]>();
  /** What a command prints. One with no entry prints nothing. */
  readonly prints = new Map<string, string>();
  /** Commands that run until they are released or stopped. */
  readonly held = new Set<string>();
  readonly saves: RunSnapshot[] = [];
  readonly files = new Map<string, string>();
  /** The environment of the program the host runs in. */
  surrounding: Readonly<Record<string, string>> = {};

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.saves.push(structuredClone(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return structuredClone(this.saves.findLast((run) => run.id === id));
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    const latest = this.saves.at(-1);
    return latest?.status === "ended" ? undefined : structuredClone(latest);
  }

  async sendProgress(): Promise<void> {}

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

  startProcess(program: string, args: readonly string[], environment: ProcessEnvironment = {}): HostProcess {
    const command = args[1];
    if (program !== "sh" || args[0] !== "-c" || command === undefined) {
      throw new Error(`the fake host cannot run "${program}"`);
    }
    const codes = this.exits.get(command) ?? [0];
    const code = (codes.length > 1 ? codes.shift() : codes[0]) ?? 0;
    let finish = (_code: number): void => {};
    const exited = new Promise<number>((resolve) => {
      finish = resolve;
    });
    const started: Started = {
      command,
      variables: { ...this.surrounding, ...environment },
      savedBefore: this.saves.map(({ status }) => status),
      stopped: false,
      release: () => finish(0),
    };
    this.log.push(command);
    this.started.push(started);
    if (!this.held.has(command)) finish(code);
    const printed = this.prints.get(command);
    return {
      output: (async function* () {
        if (printed !== undefined) yield printed;
        await exited;
      })(),
      exited,
      stop() {
        started.stopped = true;
        finish(143);
      },
    };
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }

  /** The latest saved snapshot. */
  get run(): RunSnapshot {
    const latest = this.saves.at(-1);
    assert.ok(latest, "no snapshot was saved");
    return latest;
  }

  /** The variables a command ran with the first time. */
  variablesOf(command: string): Started["variables"] {
    const started = this.started.find((one) => one.command === command);
    assert.ok(started, `"${command}" never ran`);
    return started.variables;
  }
}

/** What a session reports. A halt asks "Which one?", and a fail says "it broke". */
function reportOf(result: Outcome, sessionId: string): StationReport {
  const question = result === "halt" ? "Which one?" : undefined;
  return { result, reason: result === "fail" ? "it broke" : "done", question, sessionId, denied: [] };
}

type StationSpec = Partial<StationDefinition>;
type Hooks = Readonly<Record<string, HarnessHook>>;

/** An engine on a fake host whose sessions report the given outcomes in turn. */
class World {
  readonly host = new FakeHost();
  readonly prompts: string[] = [];
  private readonly engine = new Engine(this.host, {});
  private readonly runners: RunnerTable;

  constructor(...outcomes: Outcome[]) {
    const queue = [...outcomes];
    const { log } = this.host;
    let sessions = 0;
    const report = (sessionId: string, prompt: string): StationReport => {
      this.prompts.push(prompt);
      const outcome = queue.shift();
      if (outcome === undefined) throw new Error("the fake runner ran out of outcomes");
      return reportOf(outcome, sessionId);
    };
    this.runners = {
      fake: () => ({
        async run({ model, prompt }: StationRequest) {
          sessions += 1;
          log.push(`session ${model}`);
          return report(`s-${sessions}`, prompt);
        },
        async resume({ model, prompt, sessionId }: ResumeRequest) {
          log.push(`resume ${model}`);
          return report(sessionId, prompt);
        },
        installed: async () => true,
        agentHookProblem: () => undefined,
        skillCall: (skill) => `run:${skill}`,
      }),
    };
  }

  get log(): readonly string[] {
    return this.host.log;
  }

  /** Start a run and wait until it stops moving. */
  async start(machine: StateMachine, inputs: Record<string, string> = {}): Promise<RunEnd> {
    return (await this.engine.start({ machine, inputs, runners: this.runners })).finished;
  }

  async answer(answer: string): Promise<RunEnd> {
    return (await this.engine.answer({ id: this.host.run.id, answer, runners: this.runners })).finished;
  }

  /** Retry the paused run, first showing that it is paused. */
  async retry(startOver = false): Promise<RunEnd> {
    assert.equal(this.host.run.status, "paused");
    return (await this.engine.retry({ id: this.host.run.id, startOver, runners: this.runners })).finished;
  }

  end(): Promise<void> {
    return this.engine.end(this.host.run.id);
  }
}

/** A machine whose first station is the start. Each station's model is its own name, which the log shows. */
function machineOf(harnessHooks: Hooks, stations: Record<string, StationSpec>, inputs: StateMachine["inputs"] = {}): StateMachine {
  const full = Object.entries(stations).map(([name, spec]): [string, StationDefinition] => [
    name,
    { skill: `${name}-skill`, runner: "fake", model: name, next: {}, ...spec },
  ]);
  return {
    name: "test-machine",
    start: Object.keys(stations)[0] ?? "",
    defaultVisitLimit: 5,
    stations: Object.fromEntries(full),
    inputs,
    validators: { tests: { command: TESTS } },
    harnessHooks,
  };
}

const ALL: readonly Outcome[] = ["pass", "fail", "halt"];

/** Hooks whose command is their own name, so the log reads as hook names. */
const enter = (command: string, rest: Partial<HarnessHook> = {}): HarnessHook => ({ on: "enter", command, ...rest });
const report = (command: string, rest: Partial<HarnessHook> = {}): HarnessHook => ({ on: "report", command, ...rest });
const exit = (command: string, rest: Partial<HarnessHook> = {}): HarnessHook => ({ on: "exit", command, ...rest });

describe("when harness hooks run", () => {
  test("an enter hook runs before the session starts", async () => {
    /** The engine runs enter hooks as the station is entered. */
    const world = new World("pass");
    await world.start(machineOf({ prepare: enter("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    assert.deepEqual(world.log, ["prepare", "session build"]);
  });

  test("a report hook runs after the session reports and before the validators", async () => {
    /** A validator judges the work as the report hook left it, such as pushed. */
    const world = new World("pass");
    const hooks = { push: report("push") };
    await world.start(machineOf(hooks, { build: { validators: ["tests"], harnessHooks: ["push"] } }));
    assert.deepEqual(world.log, ["session build", "push", TESTS]);
  });

  test("an exit hook runs after the validators", async () => {
    /** The outcome is final only once the validators have judged the pass. */
    const world = new World("pass");
    const hooks = { merge: exit("merge") };
    await world.start(machineOf(hooks, { build: { validators: ["tests"], harnessHooks: ["merge"] } }));
    assert.deepEqual(world.log, ["session build", TESTS, "merge"]);
  });

  test("an exit hook runs before the next station starts", async () => {
    /** The run moves on only after the exit hook is done. */
    const world = new World("pass", "pass");
    const stations = { build: { harnessHooks: ["merge"], next: { pass: "review" } }, review: {} };
    await world.start(machineOf({ merge: exit("merge") }, stations));
    assert.deepEqual(world.log, ["session build", "merge", "session review"]);
  });

  test("a report hook runs at a station that skips its validators", async () => {
    /** `yolo` turns off validators, not harness hooks. */
    const world = new World("pass");
    const build: StationSpec = { validators: ["tests"], onValidatorFail: "yolo", harnessHooks: ["push"] };
    await world.start(machineOf({ push: report("push") }, { build }));
    assert.deepEqual(world.log, ["session build", "push"]);
  });

  test("hooks for the same moment run in the order the station lists them", async () => {
    /** The station's list sets the order, not the definitions. */
    const world = new World("pass");
    const hooks = { first: enter("first"), second: enter("second") };
    await world.start(machineOf(hooks, { build: { harnessHooks: ["second", "first"] } }));
    assert.deepEqual(world.log, ["second", "first", "session build"]);
  });

  test("a hook waits until the one before it has exited", async () => {
    /** Hooks for the same moment run one at a time. */
    const world = new World("pass");
    world.host.held.add("first");
    const hooks = { first: enter("first"), second: enter("second") };
    const { engineDone } = await beginHeld(world, machineOf(hooks, { build: { harnessHooks: ["first", "second"] } }));
    assert.deepEqual(world.log, ["first"]);
    world.host.started[0]?.release();
    await engineDone;
    assert.deepEqual(world.log, ["first", "second", "session build"]);
  });
});

/** Start a run and let it move as far as a held command allows. */
async function beginHeld(world: World, machine: StateMachine): Promise<{ engineDone: Promise<RunEnd> }> {
  const engineDone = world.start(machine);
  await settle();
  return { engineDone };
}

describe("what a hook's command can read", () => {
  test("the station's name", async () => {
    /** One script can serve several stations. */
    const world = new World("pass");
    await world.start(machineOf({ prepare: enter("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    assert.equal(world.host.variablesOf("prepare")["HARNESS_STATION"], "build");
  });

  test("the run's inputs", async () => {
    /** A hook reads an input the way a validator does (ADR-0025). */
    const world = new World("pass");
    const machine = machineOf({ prepare: enter("prepare") }, { build: { harnessHooks: ["prepare"] } }, { ticket: { required: true } });
    await world.start(machine, { ticket: "42" });
    assert.equal(world.host.variablesOf("prepare")["HARNESS_INPUT_TICKET"], "42");
  });

  test("no outcome in an enter hook, even when the host's own environment has one", async () => {
    /** Nothing has been reported yet, so a stray value must not leak in. */
    const world = new World("pass");
    world.host.surrounding = { HARNESS_OUTCOME: "fail" };
    await world.start(machineOf({ prepare: enter("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    assert.equal(world.host.variablesOf("prepare")["HARNESS_OUTCOME"], undefined);
  });

  test("the reported outcome in a report hook", async () => {
    /** The outcome so far is what the session said. */
    const world = new World("fail");
    const hooks = { push: report("push", { outcomes: ["fail"] }) };
    await world.start(machineOf(hooks, { build: { harnessHooks: ["push"] } }));
    assert.equal(world.host.variablesOf("push")["HARNESS_OUTCOME"], "fail");
  });

  test("the final outcome in an exit hook", async () => {
    /** Failed validators turn a reported pass into a fail. */
    const world = new World("pass", "pass");
    world.host.exits.set(TESTS, [1]);
    const hooks = { clean: exit("clean", { outcomes: ["fail"] }) };
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["clean"], next: { fail: "fix" } };
    await world.start(machineOf(hooks, { build, fix: {} }));
    assert.equal(world.host.variablesOf("clean")["HARNESS_OUTCOME"], "fail");
  });
});

describe("which outcomes a hook runs on", () => {
  for (const moment of ["report", "exit"] as const) {
    for (const outcome of ALL) {
      test(`${moment === "exit" ? "an exit" : "a report"} hook that lists all three runs on ${outcome}`, async () => {
        /** No outcome is off limits, and all three may be listed at once. */
        const world = new World(outcome);
        const hooks = { any: { on: moment, command: "any", outcomes: ALL } };
        await world.start(machineOf(hooks, { build: { harnessHooks: ["any"] } }));
        assert.deepEqual(world.log, ["session build", "any"]);
      });
    }

    test(`${moment === "exit" ? "an exit" : "a report"} hook that lists none runs only on pass`, async () => {
      /** The happy path is the default, and a skipped hook does not hold back the next one. */
      const world = new World("fail");
      const hooks = { plain: { on: moment, command: "plain" }, any: { on: moment, command: "any", outcomes: ALL } };
      await world.start(machineOf(hooks, { build: { harnessHooks: ["plain", "any"] } }));
      assert.deepEqual(world.log, ["session build", "any"]);
    });

    test(`${moment === "exit" ? "an exit" : "a report"} hook that lists none runs on pass`, async () => {
      /** Leaving the list out means pass. */
      const world = new World("pass");
      const hooks = { plain: { on: moment, command: "plain" } };
      await world.start(machineOf(hooks, { build: { harnessHooks: ["plain"] } }));
      assert.deepEqual(world.log, ["session build", "plain"]);
    });

    test(`${moment === "exit" ? "an exit" : "a report"} hook that writes pass out runs on pass`, async () => {
      /** Writing the default is allowed and changes nothing. */
      const world = new World("pass");
      const hooks = { plain: { on: moment, command: "plain", outcomes: ["pass"] as const } };
      await world.start(machineOf(hooks, { build: { harnessHooks: ["plain"] } }));
      assert.deepEqual(world.log, ["session build", "plain"]);
    });
  }

  test("a report hook goes by what the session reported, not by the validators", async () => {
    /** The validators have not run yet when a report hook does. */
    const world = new World("pass", "pass");
    world.host.exits.set(TESTS, [1]);
    const hooks = { passed: report("passed"), failed: report("failed", { outcomes: ["fail"] }) };
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["passed", "failed"], next: { fail: "fix" } };
    await world.start(machineOf(hooks, { build, fix: {} }));
    assert.deepEqual(world.log, ["session build", "passed", TESTS, "session fix"]);
  });

  test("an exit hook goes by the final outcome, not by what the session reported", async () => {
    /** Work whose validators failed never reaches a hook meant for a pass. */
    const world = new World("pass", "pass");
    world.host.exits.set(TESTS, [1]);
    const hooks = { passed: exit("passed"), failed: exit("failed", { outcomes: ["fail"] }) };
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["passed", "failed"], next: { fail: "fix" } };
    await world.start(machineOf(hooks, { build, fix: {} }));
    assert.deepEqual(world.log, ["session build", TESTS, "failed", "session fix"]);
  });

  test("a run that hits a visit limit runs no hooks for the visit it refused", async () => {
    /** The station was not entered again, so it has no new outcome. */
    const world = new World("fail");
    const hooks = { prepare: enter("prepare"), any: exit("any", { outcomes: ALL }) };
    const build: StationSpec = { harnessHooks: ["prepare", "any"], next: { fail: "build" }, visitLimit: 1 };
    await world.start(machineOf(hooks, { build }));
    assert.deepEqual(world.log, ["prepare", "session build", "any"]);
  });
});

describe("exit hooks at a station that asks about failed validators", () => {
  const hooks = { waiting: exit("waiting", { outcomes: ["halt"] }), failed: exit("failed", { outcomes: ["fail"] }) };
  const stations: Record<string, StationSpec> = {
    build: {
      validators: ["tests"],
      onValidatorFail: "halt",
      harnessHooks: ["waiting", "failed"],
      next: { fail: "fix" },
    },
    fix: {},
  };

  function failing(): World {
    const world = new World("pass", "pass");
    world.host.exits.set(TESTS, [1]);
    return world;
  }

  test("a hook for halt runs when the run stops to ask", async () => {
    /** Only the halt hook runs while the user has not answered. */
    const world = failing();
    await world.start(machineOf(hooks, stations));
    assert.deepEqual(world.log, ["session build", TESTS, "waiting"]);
  });

  test("a hook for halt runs before the user is asked", async () => {
    /** The question goes out only once the hook is done. */
    const world = failing();
    await world.start(machineOf(hooks, stations));
    const waiting = world.host.started.find(({ command }) => command === "waiting");
    assert.equal(waiting?.savedBefore.includes("halted"), false);
  });

  test("a hook for fail runs after the answer and before the next station", async () => {
    /** The answer turns the halt into a fail, which has its own hooks. */
    const world = failing();
    await world.start(machineOf(hooks, stations));
    await world.answer("update the tests");
    assert.deepEqual(world.log, ["session build", TESTS, "waiting", "failed", "session fix"]);
  });
});

describe("enter hooks when a visit continues a session", () => {
  test("run again when an answer continues the session", async () => {
    /** Every visit runs its enter hooks unless the hook says otherwise. */
    const world = new World("halt", "pass");
    await world.start(machineOf({ prepare: enter("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    await world.answer("this one");
    assert.deepEqual(world.log, ["prepare", "session build", "prepare", "resume build"]);
  });

  test("run again when a failed validator continues the session", async () => {
    /** A failure sent back into the session is a visit too (ADR-0020). */
    const world = new World("pass", "pass");
    world.host.exits.set(TESTS, [1, 0]);
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["prepare"] };
    await world.start(machineOf({ prepare: enter("prepare") }, { build }));
    assert.deepEqual(world.log, ["prepare", "session build", TESTS, "prepare", "resume build", TESTS]);
  });

  test("are skipped when set to new sessions only", async () => {
    /** A script that is unsafe to run twice can stay out of a continued session. */
    const world = new World("halt", "pass");
    const hooks = { fresh: enter("fresh", { onResume: false }) };
    await world.start(machineOf(hooks, { build: { harnessHooks: ["fresh"] } }));
    await world.answer("this one");
    assert.deepEqual(world.log, ["fresh", "session build", "resume build"]);
  });

  test("set to new sessions only run when the station is entered again in a new session", async () => {
    /** The setting is about the session, not about the first visit. */
    const world = new World("fail", "pass");
    const hooks = { fresh: enter("fresh", { onResume: false }) };
    await world.start(machineOf(hooks, { build: { harnessHooks: ["fresh"], next: { fail: "build" } } }));
    assert.deepEqual(world.log, ["fresh", "session build", "fresh", "session build"]);
  });
});

describe("settings a station overrides", () => {
  test("outcomes a station sets replace the hook's own", async () => {
    /** The station's list wins over the default. */
    const world = new World("fail");
    const harnessHooks = [{ name: "push", outcomes: ["fail"] as const }];
    await world.start(machineOf({ push: report("push") }, { build: { harnessHooks } }));
    assert.deepEqual(world.log, ["session build", "push"]);
  });

  test("whether a hook runs on a continued session can differ per station", async () => {
    /** The station's setting wins over the default. */
    const world = new World("halt", "pass");
    const harnessHooks = [{ name: "prepare", onResume: false }];
    await world.start(machineOf({ prepare: enter("prepare") }, { build: { harnessHooks } }));
    await world.answer("this one");
    assert.deepEqual(world.log, ["prepare", "session build", "resume build"]);
  });

  test("what a failure does can differ per station", async () => {
    /** A hook that pauses by default can be ignored at one station. */
    const world = new World("pass");
    world.host.exits.set("prepare", [1]);
    const harnessHooks = [{ name: "prepare", onFail: "ignore" as const }];
    await world.start(machineOf({ prepare: enter("prepare") }, { build: { harnessHooks } }));
    assert.deepEqual(world.log, ["prepare", "session build"]);
  });

  test("an override at one station leaves the others on the hook's own settings", async () => {
    /** `build` moves the hook to halts, and `review` still runs it on a pass. */
    const world = new World("pass", "pass");
    const stations: Record<string, StationSpec> = {
      build: { harnessHooks: [{ name: "push", outcomes: ["halt"] }], next: { pass: "review" } },
      review: { harnessHooks: ["push"] },
    };
    await world.start(machineOf({ push: report("push") }, stations));
    assert.deepEqual(world.log, ["session build", "session review", "push"]);
  });

  test("a setting the station leaves out stays the hook's own", async () => {
    /** Overriding one setting does not reset the others to the harness's defaults. */
    const world = new World("fail");
    const hooks = { push: report("push", { outcomes: ["fail"] }) };
    const harnessHooks = [{ name: "push", onFail: "ignore" as const }];
    await world.start(machineOf(hooks, { build: { harnessHooks } }));
    assert.deepEqual(world.log, ["session build", "push"]);
  });

  test("a station may list one hook twice with different settings", async () => {
    /** Each entry stands on its own. */
    const world = new World("pass");
    const harnessHooks: HarnessHookEntry[] = [{ name: "push", outcomes: ["fail"] }, "push", { name: "push", outcomes: ["pass"] }];
    await world.start(machineOf({ push: report("push") }, { build: { harnessHooks } }));
    assert.deepEqual(world.log, ["session build", "push", "push"]);
  });
});

describe("a hook that fails on halt", () => {
  const ENTER_HOOKS = { first: enter("first"), second: enter("second"), third: enter("third") };
  const LISTS_THREE = { build: { harnessHooks: ["first", "second", "third"] } };

  /** A world where the command fails the first time and passes after that. */
  function failingOnce(command: string, ...outcomes: Outcome[]): World {
    const world = new World(...outcomes);
    world.host.exits.set(command, [1, 0]);
    world.host.prints.set(command, "not logged in");
    return world;
  }

  test("pauses the run", async () => {
    /** Halt is what a failure does when the hook sets nothing. */
    const end = await failingOnce("second", "pass").start(machineOf(ENTER_HOOKS, LISTS_THREE));
    assert.equal(end.outcome, "paused");
  });

  test("gives the hook's name and what it printed", async () => {
    /** The main agent needs both to fix it. */
    const world = failingOnce("second", "pass");
    await world.start(machineOf(ENTER_HOOKS, LISTS_THREE));
    assert.deepEqual(world.host.run.problem, {
      station: "build",
      step: "hook",
      printed: "not logged in",
      timesInARow: 1,
      hook: { name: "second", moment: "enter", position: 1 },
    });
  });

  test("gives the exit code when the hook printed nothing", async () => {
    /** A silent script still leaves something to go on. */
    const world = new World("pass");
    world.host.exits.set("first", [37]);
    await world.start(machineOf(ENTER_HOOKS, LISTS_THREE));
    assert.match(world.host.run.problem?.printed ?? "", /\b37\b/);
  });

  test("holds back the hooks after it and the session", async () => {
    /** Nothing goes on from a broken step. */
    const world = failingOnce("second", "pass");
    await world.start(machineOf(ENTER_HOOKS, LISTS_THREE));
    assert.deepEqual(world.log, ["first", "second"]);
  });

  test("runs again on a retry, and then the ones after it", async () => {
    /** The hooks that already passed do not repeat. */
    const world = failingOnce("second", "pass");
    await world.start(machineOf(ENTER_HOOKS, LISTS_THREE));
    await world.retry();
    assert.deepEqual(world.log, ["first", "second", "second", "third", "session build"]);
  });

  test("does not use up a visit when it is retried", async () => {
    /** A visit limit never ends a run for its breakages (ADR-0036). */
    const world = failingOnce("second", "pass");
    await world.start(machineOf(ENTER_HOOKS, LISTS_THREE));
    await world.retry();
    assert.equal(world.host.run.visits["build"], 1);
  });

  test("counts how many times in a row it has failed", async () => {
    /** The main agent asks the user once its fixes keep failing. */
    const world = new World("pass");
    world.host.exits.set("second", [1]);
    await world.start(machineOf(ENTER_HOOKS, LISTS_THREE));
    await world.retry();
    assert.equal(world.host.run.problem?.timesInARow, 2);
  });

  test("starts the count again when a different hook fails", async () => {
    /** Fixing one hook is progress, even when the next one breaks. */
    const world = failingOnce("second", "pass");
    world.host.exits.set("third", [1]);
    await world.start(machineOf(ENTER_HOOKS, LISTS_THREE));
    await world.retry();
    assert.deepEqual([world.host.run.problem?.hook?.name, world.host.run.problem?.timesInARow], ["third", 1]);
  });

  test("on enter still sends the user's answer into the session after a retry", async () => {
    /** The answer waits for the hook and is not lost. */
    const world = new World("halt", "pass");
    world.host.exits.set("prepare", [0, 1, 0]);
    await world.start(machineOf({ prepare: enter("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    await world.answer("this one");
    await world.retry();
    assert.deepEqual([world.log.at(-1), world.prompts.at(-1)], ["resume build", "this one"]);
  });

  test("on report goes on to the validators after a retry", async () => {
    /** The session's work stands, so it does not run again. */
    const world = failingOnce("push", "pass");
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["push"] };
    await world.start(machineOf({ push: report("push") }, { build }));
    await world.retry();
    assert.deepEqual(world.log, ["session build", "push", "push", TESTS]);
  });

  test("on exit goes on to the next station after a retry", async () => {
    /** Neither the session nor the validators run again. */
    const world = failingOnce("merge", "pass", "pass");
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["merge"], next: { pass: "review" } };
    await world.start(machineOf({ merge: exit("merge") }, { build, review: {} }));
    await world.retry();
    assert.deepEqual(world.log, ["session build", TESTS, "merge", "merge", "session review"]);
  });

  test("on exit after a reported fail still carries the reason on after a retry", async () => {
    /** The next station learns why the last one failed. */
    const world = failingOnce("clean", "fail", "pass");
    const hooks = { clean: exit("clean", { outcomes: ["fail"] }) };
    await world.start(machineOf(hooks, { build: { harnessHooks: ["clean"], next: { fail: "fix" } }, fix: {} }));
    await world.retry();
    assert.match(world.prompts[1] ?? "", /it broke/);
  });

  test("on exit after failed validators still carries them on after a retry", async () => {
    /** The next station learns which command failed. */
    const world = failingOnce("clean", "pass", "pass");
    world.host.exits.set(TESTS, [1]);
    const hooks = { clean: exit("clean", { outcomes: ["fail"] }) };
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["clean"], next: { fail: "fix" } };
    await world.start(machineOf(hooks, { build, fix: {} }));
    await world.retry();
    assert.match(world.prompts[1] ?? "", /npm test/);
  });

  test("on exit after an answer still carries the answer on after a retry", async () => {
    /** The user does not have to answer twice. */
    const world = failingOnce("clean", "pass", "pass");
    world.host.exits.set(TESTS, [1]);
    const hooks = { clean: exit("clean", { outcomes: ["fail"] }) };
    const build: StationSpec = {
      validators: ["tests"],
      onValidatorFail: "halt",
      harnessHooks: ["clean"],
      next: { fail: "fix" },
    };
    await world.start(machineOf(hooks, { build, fix: {} }));
    await world.answer("update the tests");
    await world.retry();
    assert.match(world.prompts[1] ?? "", /update the tests/);
  });

  test("on exit after a halt still asks the station's question after a retry", async () => {
    /** The question waits for the hook and is not lost. */
    const world = failingOnce("waiting", "halt");
    const hooks = { waiting: exit("waiting", { outcomes: ["halt"] }) };
    await world.start(machineOf(hooks, { build: { harnessHooks: ["waiting"] } }));
    const end = await world.retry();
    assert.deepEqual([end.outcome, end.question], ["halt", "Which one?"]);
  });

  test("on enter runs again before the new session when the station starts over", async () => {
    /** Starting over replaces the session, not the hook that has to pass first. */
    const world = new World("halt", "pass");
    world.host.exits.set("prepare", [0, 1, 0]);
    await world.start(machineOf({ prepare: enter("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    await world.answer("this one");
    await world.retry(true);
    assert.deepEqual(world.log, ["prepare", "session build", "prepare", "prepare", "session build"]);
  });

  for (const moment of ["report", "exit"] as const) {
    test(`on ${moment} leaves the enter hooks out when the station starts over`, async () => {
      /** Starting over is not a new visit, so only the work and what follows it repeat. */
      const world = failingOnce("broken", "pass", "pass");
      const hooks = { prepare: enter("prepare"), broken: { on: moment, command: "broken" } };
      await world.start(machineOf(hooks, { build: { harnessHooks: ["prepare", "broken"] } }));
      await world.retry(true);
      assert.deepEqual(world.log, ["prepare", "session build", "broken", "session build", "broken"]);
    });
  }
});

describe("a hook that fails on ignore", () => {
  const hooks = { push: report("push", { onFail: "ignore" }), after: report("after") };

  test("lets the run carry on", async () => {
    /** The hooks after it and the next station still run. */
    const world = new World("pass", "pass");
    world.host.exits.set("push", [1]);
    const build: StationSpec = { harnessHooks: ["push", "after"], next: { pass: "review" } };
    await world.start(machineOf(hooks, { build, review: {} }));
    assert.deepEqual(world.log, ["session build", "push", "after", "session review"]);
  });

  test("is kept with the run under its station", async () => {
    /** The pane reads the failure from the snapshot. */
    const world = new World("pass");
    world.host.exits.set("push", [1]);
    world.host.prints.set("push", "no remote");
    await world.start(machineOf(hooks, { build: { harnessHooks: ["push"] } }));
    assert.deepEqual(world.host.run.hookFailures, { build: [{ hook: "push", printed: "no remote" }] });
  });

  test("is dropped once a later visit's hook succeeds", async () => {
    /** The pane shows how the station's latest visit went. */
    const world = new World("pass", "pass");
    world.host.exits.set("prepare", [1, 0]);
    world.host.exits.set(TESTS, [1, 0]);
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["prepare"] };
    await world.start(machineOf({ prepare: enter("prepare", { onFail: "ignore" }) }, { build }));
    const shown = (run: RunSnapshot): boolean => (run.hookFailures?.["build"] ?? []).length > 0;
    assert.deepEqual([world.host.saves.some(shown), shown(world.host.run)], [true, false]);
  });

  test("shows in the pane right under its station", () => {
    /** The user sees which hook failed and where. */
    const machine = machineOf(hooks, { build: { harnessHooks: ["push"], next: { pass: "review" } }, review: {} });
    const rows = runSection(paneRun(machine), 0).rows.map(({ text, note }) => `${text} ${note}`);
    assert.equal(rows.length, 3);
    assert.match(rows[1] ?? "", /push.*fail/);
  });
});

/** A run at `review` whose `build` station passed with an ignored hook failure. */
function paneRun(machine: StateMachine): RunSnapshot {
  return {
    id: "run-1",
    machine,
    inputs: {},
    status: "running",
    current: "review",
    enteredAt: 0,
    stations: { build: "pass", review: "running" },
    visits: { build: 1, review: 1 },
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem: undefined,
    hookFailures: { build: [{ hook: "push", printed: "no remote" }] },
    outcome: undefined,
    session: undefined,
    denied: {},
  };
}

describe("ending a run while a hook runs", () => {
  /** A run whose enter hook runs until something stops it. */
  async function midHook(): Promise<{ world: World; engineDone: Promise<RunEnd> }> {
    const world = new World("pass");
    world.host.held.add("prepare");
    const { engineDone } = await beginHeld(
      world,
      machineOf({ prepare: enter("prepare") }, { build: { harnessHooks: ["prepare"] } }),
    );
    assert.deepEqual(world.log, ["prepare"]);
    return { world, engineDone };
  }

  test("stops the hook", async () => {
    /** No script outlives its run. */
    const { world } = await midHook();
    await world.end();
    assert.equal(world.host.started[0]?.stopped, true);
  });

  test("ends the run as stopped, not paused", async () => {
    /** A hook the user stopped did not break. */
    const { world, engineDone } = await midHook();
    await world.end();
    assert.equal((await engineDone).outcome, "stopped");
  });

  test("starts no session after the hook", async () => {
    /** Nothing of the run goes on. */
    const { world, engineDone } = await midHook();
    await world.end();
    await engineDone;
    assert.deepEqual(world.log, ["prepare"]);
  });
});

describe("starting a machine that names an unknown harness hook", () => {
  for (const [form, entry] of [["a name", "missing"], ["an override", { name: "missing" }]] as const) {
    test(`is refused when the station lists it as ${form}`, async () => {
      /** The engine checks a machine that did not come through the loader. */
      const started = new World("pass").start(machineOf({}, { build: { harnessHooks: [entry] } }));
      await assert.rejects(started, (error) => error instanceof UnknownHarnessHookError && error.harnessHook === "missing");
    });
  }
});

describe("harness hooks in the global config", () => {
  type Json = Record<string, unknown>;

  const PREPARE = { on: "enter", command: "prepare.sh" };
  const PUSH = { on: "report", command: "push.sh" };
  const MERGE = { on: "exit", command: "merge.sh" };

  /** Load a config with these hooks and one station, `build`, that lists these entries. */
  async function load(harnessHooks: Json, entries: readonly unknown[] = []): ReturnType<typeof loadConfig> {
    const host = new FakeHost();
    const config = {
      runners: { fake: {} },
      stations: { build: { skill: "build-it", runner: "fake", model: "m1", harnessHooks: entries } },
      stateMachines: { full: { start: "build", defaultVisitLimit: 3, stations: { build: {} } } },
      harnessHooks,
    };
    host.files.set(CONFIG_PATH, JSON.stringify(config));
    const runners: RunnerTable = {
      fake: () => ({
        run: async () => reportOf("pass", "s-1"),
        resume: async () => reportOf("pass", "s-1"),
        installed: async () => true,
        agentHookProblem: () => undefined,
        skillCall: (skill) => skill,
      }),
    };
    return loadConfig({ machine: "full", repoRoot: "/work/repo", host, runners, versionControls: {} });
  }

  /** Every problem as its kind and pointer. */
  async function problemsOf(harnessHooks: Json, entries: readonly unknown[] = []): Promise<string[]> {
    const result = await load(harnessHooks, entries);
    return result.ok ? [] : result.problems.map(({ kind, pointer }) => `${kind} ${pointer}`);
  }

  test("reach the machine as written", async () => {
    /** The snapshot then holds the hooks the run started with (ADR-0027). */
    const hooks = { prepare: PREPARE, push: { ...PUSH, outcomes: ["pass", "fail", "halt"], onFail: "ignore" } };
    const result = await load(hooks, ["prepare"]);
    assert.deepEqual(result.ok && result.config.machine.harnessHooks, hooks);
  });

  test("reach the station as listed, overrides included", async () => {
    /** Both forms of an entry are accepted in one list. */
    const entries = ["push", { name: "prepare", onResume: false, onFail: "ignore" }, { name: "push", outcomes: ["halt"] }];
    const result = await load({ prepare: PREPARE, push: PUSH }, entries);
    assert.deepEqual(result.ok && result.config.machine.stations["build"]?.harnessHooks, entries);
  });

  test("a station naming one the config does not define is a problem", async () => {
    /** No run starts with a hook that can't run. */
    assert.deepEqual(await problemsOf({ push: PUSH }, ["push", "missing"]), [
      "unknown-harness-hook /stations/build/harnessHooks/1",
    ]);
  });

  test("a station overriding one the config does not define is a problem", async () => {
    /** The pointer leads to the name at fault. */
    assert.deepEqual(await problemsOf({ push: PUSH }, [{ name: "missing" }]), [
      "unknown-harness-hook /stations/build/harnessHooks/0/name",
    ]);
  });

  test("an enter hook that sets outcomes is a problem", async () => {
    /** A station being entered has no outcome yet. A hook no station lists is checked too. */
    assert.deepEqual(await problemsOf({ prepare: { ...PREPARE, outcomes: ["pass"] } }), [
      "misplaced-hook-setting /harnessHooks/prepare/outcomes",
    ]);
  });

  test("a station setting outcomes on an enter hook is a problem", async () => {
    /** An override follows the same rule as the definition. */
    assert.deepEqual(await problemsOf({ prepare: PREPARE }, [{ name: "prepare", outcomes: ["pass"] }]), [
      "misplaced-hook-setting /stations/build/harnessHooks/0/outcomes",
    ]);
  });

  for (const [moment, hook] of [["report", PUSH], ["exit", MERGE]] as const) {
    test(`setting whether a hook runs on a continued session is a problem on ${moment}`, async () => {
      /** The setting means something only as a station is entered. */
      assert.deepEqual(await problemsOf({ late: { ...hook, onResume: true } }), [
        "misplaced-hook-setting /harnessHooks/late/onResume",
      ]);
    });

    test(`a station overriding whether a hook runs on a continued session is a problem on ${moment}`, async () => {
      /** An override follows the same rule as the definition. */
      assert.deepEqual(await problemsOf({ late: hook }, [{ name: "late", onResume: true }]), [
        "misplaced-hook-setting /stations/build/harnessHooks/0/onResume",
      ]);
    });
  }

  const badHooks: [string, Json, string][] = [
    ["an empty outcomes list", { ...PUSH, outcomes: [] }, "/outcomes"],
    ["an outcome that does not exist", { ...PUSH, outcomes: ["pass", "paused"] }, "/outcomes/1"],
    ["outcomes that are not a list", { ...PUSH, outcomes: "pass" }, "/outcomes"],
    ["a failure setting that does not exist", { ...PUSH, onFail: "fail" }, "/onFail"],
    ["a continued-session setting that is not true or false", { ...PREPARE, onResume: "yes" }, "/onResume"],
    ["a moment that does not exist", { ...PUSH, on: "leave" }, "/on"],
    ["no moment", { command: "push.sh" }, ""],
    ["no command", { on: "report" }, ""],
    ["an empty command", { ...PUSH, command: "" }, "/command"],
    ["a key hooks do not have", { ...PUSH, event: "Stop" }, "/event"],
  ];
  for (const [what, hook, at] of badHooks) {
    test(`a hook with ${what} is a problem`, async () => {
      /** The loader checks what the schema says (ADR-0017). */
      assert.deepEqual(await problemsOf({ hook }), [`schema /harnessHooks/hook${at}`]);
    });
  }

  const badEntries: [string, unknown, string][] = [
    ["overrides the moment", { name: "push", on: "exit" }, "/on"],
    ["overrides the command", { name: "push", command: "other.sh" }, "/command"],
    ["sets an empty outcomes list", { name: "push", outcomes: [] }, "/outcomes"],
    ["sets an outcome that does not exist", { name: "push", outcomes: ["stopped"] }, "/outcomes/0"],
    ["sets a failure setting that does not exist", { name: "push", onFail: "fail" }, "/onFail"],
    ["leaves out the name", { onFail: "ignore" }, ""],
    ["is an empty name", "", ""],
    ["is neither a name nor an object", 3, ""],
  ];
  for (const [what, entry, at] of badEntries) {
    test(`a station's entry that ${what} is a problem`, async () => {
      /** A station may change three settings and nothing else (ADR-0037). */
      assert.deepEqual(await problemsOf({ push: PUSH }, [entry]), [`schema /stations/build/harnessHooks/0${at}`]);
    });
  }
});

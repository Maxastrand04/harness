import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import type { Verdict } from "../engine/handler.ts";
import type { HarnessHook, HookMoment, StateMachine, StationDefinition, ValidatorDefinition } from "../engine/machine.ts";
import { Engine } from "../engine/run.ts";
import type { ActiveRun, RunEnd } from "../engine/run.ts";
import type { PartState, RunSnapshot, StationPart, StationState } from "../engine/snapshot.ts";
import { runValidators } from "../engine/validator.ts";
import type { ValidatorProgress } from "../engine/validator.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { SessionDiedError } from "../runner/errors/session-died.ts";
import type { ResumeRequest, RunnerTable, StationReport, StationRequest } from "../runner/runner.ts";
import { runSection } from "../ui/run-section.ts";
import type { Row } from "../ui/section.ts";
import type { VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

/** Let everything that can move on without outside help do so. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await turn();
}

/** A host that runs scripted shell commands and keeps every snapshot it was given. */
class FakeHost implements Host {
  /** Every shell command run, in order. */
  readonly commands: string[] = [];
  /** What a command exits with, one per time it runs, the last one repeating. A command with no entry exits 0. */
  readonly exits = new Map<string, number[]>();
  /** Commands that run until they are stopped. */
  readonly held = new Set<string>();
  /** Every snapshot saved, in order. */
  readonly saves: RunSnapshot[] = [];
  readonly stored = new Map<string, RunSnapshot>();

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.saves.push(structuredClone(snapshot));
    this.stored.set(snapshot.id, structuredClone(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return structuredClone(this.stored.get(id));
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return structuredClone([...this.stored.values()].find(({ status }) => status !== "ended"));
  }

  async sendProgress(): Promise<void> {}

  startProcess(_command: string, args: readonly string[]): HostProcess {
    const script = args[1] ?? "";
    this.commands.push(script);
    const exits = this.exits.get(script) ?? [0];
    const code = (exits.length > 1 ? exits.shift() : exits[0]) ?? 0;
    let stop = (): void => {};
    const exited = this.held.has(script)
      ? new Promise<number>((resolve) => {
          stop = () => resolve(143);
        })
      : Promise.resolve(code);
    return {
      output: (async function* () {
        await exited;
      })(),
      exited,
      stop: () => stop(),
    };
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }

  async readTextFile(): Promise<string> {
    throw new Error("the fake host holds no files");
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }
}

type Reply = Pick<StationReport, "result"> & Partial<StationReport>;
type Step = Reply | Error | "works" | "never named";

const PASS: Reply = { result: "pass" };
const FAIL: Reply = { result: "fail", reason: "gave up" };
const ASK: Reply = { result: "halt", question: "Which database?" };
/** The command a session that works until it is stopped runs. */
const AGENT = "agent";

interface SessionCall {
  readonly kind: "run" | "resume";
  readonly prompt: string;
}

/** A runner whose sessions take the next step of the script. `works` runs until stopped, and `never named` does so without giving its id. */
function scriptedRunner(steps: readonly Step[]): { runners: RunnerTable; calls: SessionCall[] } {
  const queue = [...steps];
  const calls: SessionCall[] = [];
  let sessions = 0;
  const next = async (request: StationRequest | ResumeRequest, id: string, host: Host): Promise<StationReport> => {
    const step = queue.shift();
    if (step === undefined) throw new Error("the runner ran out of scripted steps");
    if (step instanceof Error) throw step;
    if (step !== "never named") request.onSession(id);
    const works = step === "works" || step === "never named";
    if (works) await host.startProcess("sh", ["-c", AGENT]).exited;
    return { reason: "done", question: undefined, denied: [], sessionId: id, ...(works ? PASS : step) };
  };
  const runners: RunnerTable = {
    fake: (host) => ({
      run(request) {
        calls.push({ kind: "run", prompt: request.prompt });
        sessions += 1;
        return next(request, `session-${sessions}`, host);
      },
      resume(request) {
        calls.push({ kind: "resume", prompt: request.prompt });
        return next(request, request.sessionId, host);
      },
      installed: async () => true,
      agentHookProblem: () => undefined,
      skillCall: (skill) => skill,
    }),
  };
  return { runners, calls };
}

interface Plan {
  readonly stations: Readonly<Record<string, Partial<StationDefinition>>>;
  readonly hooks?: Readonly<Record<string, Omit<HarnessHook, "command">>>;
  readonly validators?: Readonly<Record<string, ValidatorDefinition>>;
  readonly visitLimit?: number;
}

/** A machine that starts at its first station. A hook's or validator's command is its own name. */
function machineOf({ stations, hooks = {}, validators = {}, visitLimit = 5 }: Plan): StateMachine {
  const listed = Object.values(stations).flatMap((station) => station.validators ?? []);
  return {
    name: "full",
    start: Object.keys(stations)[0] ?? "",
    defaultVisitLimit: visitLimit,
    inputs: {},
    stations: Object.fromEntries(
      Object.entries(stations).map(([name, station]) => [
        name,
        { skill: name, runner: "fake", model: "opus", next: {}, ...station },
      ]),
    ),
    harnessHooks: Object.fromEntries(Object.entries(hooks).map(([name, hook]) => [name, { ...hook, command: name }])),
    validators: { ...Object.fromEntries(listed.map((name) => [name, { command: name }])), ...validators },
  };
}

interface Setup {
  /** What the sessions do, in order. */
  readonly steps?: readonly Step[];
  /** What each command exits with, one per time it runs. */
  readonly exits?: Readonly<Record<string, readonly number[]>>;
  /** Commands that run until stopped. */
  readonly held?: readonly string[];
  /** What the `hub` module's validator does each time it judges. */
  readonly verdicts?: readonly (Verdict | Error)[];
}

/** One engine on one host, and what a test does to its run. */
class Bench {
  readonly host = new FakeHost();
  readonly engine: Engine;
  readonly runners: RunnerTable;
  readonly calls: SessionCall[];

  constructor({ runners, calls }: ReturnType<typeof scriptedRunner>, versionControls: VersionControlTable) {
    this.runners = runners;
    this.calls = calls;
    this.engine = new Engine(this.host, versionControls);
  }

  latest(): RunSnapshot {
    const run = [...this.host.stored.values()].at(-1);
    assert.ok(run, "expected a stored run");
    return run;
  }

  start(machine: StateMachine): Promise<RunEnd | undefined> {
    return reach(this.engine.start({ machine, inputs: {}, runners: this.runners }));
  }

  answer(text: string): Promise<RunEnd | undefined> {
    return reach(this.engine.answer({ id: this.latest().id, answer: text, runners: this.runners }));
  }

  retry(startOver = false): Promise<RunEnd | undefined> {
    return reach(this.engine.retry({ id: this.latest().id, startOver, runners: this.runners }));
  }

  recover(loadRunners = async (): Promise<RunnerTable> => this.runners): Promise<RunEnd | undefined> {
    return reach(this.engine.recover({ loadRunners }));
  }

  /** The host's next life, after it died where the run is now. Only the stored run and the rest of the script are left. */
  reborn(held: readonly string[] = [], change = (run: RunSnapshot): RunSnapshot => run): Bench {
    assert.equal(this.latest().status, "running", "expected the host to die mid-station");
    const next = new Bench({ runners: this.runners, calls: this.calls }, {});
    for (const command of held) next.host.held.add(command);
    const run = change(structuredClone(this.latest()));
    next.host.stored.set(run.id, run);
    this.calls.length = 0;
    return next;
  }

  /** The host's next life, after it died right after the first save that shows the run moving with these parts. */
  rebornAt(...parts: readonly string[]): Bench {
    const save = this.host.saves.find((run) => run.status === "running" && partsOf(run).join() === parts.join());
    assert.ok(save, `expected a save with ${parts.join()}`);
    const next = new Bench({ runners: this.runners, calls: this.calls }, {});
    next.host.stored.set(save.id, structuredClone(save));
    this.calls.length = 0;
    return next;
  }
}

function bench({ steps = [PASS], exits = {}, held = [], verdicts = [] }: Setup = {}): Bench {
  const queue = [...verdicts];
  const hub = () => ({
    requirement: "The hub must be green.",
    commands: [],
    judge: async (): Promise<Verdict> => {
      const verdict = queue.shift() ?? { passed: true };
      if (verdict instanceof Error) throw verdict;
      return verdict;
    },
  });
  const made = new Bench(scriptedRunner(steps), { hub });
  for (const [command, codes] of Object.entries(exits)) made.host.exits.set(command, [...codes]);
  for (const command of held) made.host.held.add(command);
  return made;
}

/** Let the run go as far as it can. Gives where it stopped, or `undefined` while something still works. */
async function reach(starting: Promise<ActiveRun | undefined>): Promise<RunEnd | undefined> {
  const active = await starting;
  let end: RunEnd | undefined;
  active?.finished.then(
    (reached) => {
      end = reached;
    },
    () => {},
  );
  await settle();
  return end;
}

const labelOf = (part: StationPart): string => (part.kind === "session" ? "session" : part.name);

/** Each part of a station in order, as `name state`. */
function partsOf(run: RunSnapshot | undefined, station = "build"): string[] {
  return (run?.parts?.[station] ?? []).map((part) => `${labelOf(part)} ${part.state}`);
}

/** Every state the part at this place went through, as the saves show them, each listed once per change. */
function historyOf(host: FakeHost, index: number, station = "build"): PartState[] {
  const states = host.saves.flatMap((run) => run.parts?.[station]?.[index]?.state ?? []);
  return states.filter((state, at) => state !== states[at - 1]);
}

const ENTER = { on: "enter" } as const;
const REPORT = { on: "report" } as const;
const EXIT = { on: "exit" } as const;
const EVERY = ["pass", "fail", "halt"] as const;
const MOMENTS: readonly HookMoment[] = ["enter", "report", "exit"];

/** A station with one hook per moment and two validators. */
const FULL_HOOKS = { setup: ENTER, push: REPORT, notify: EXIT };
const FULL_STATION = { harnessHooks: ["setup", "push", "notify"], validators: ["unit", "lint"] };
const FULL = machineOf({ stations: { build: FULL_STATION }, hooks: FULL_HOOKS });
const FULL_PENDING = ["setup pending", "session pending", "push pending", "unit pending", "lint pending", "notify pending"];

/** A station whose middle validator can be made unable to run. */
const HUB_BUILD = machineOf({
  stations: { build: { harnessHooks: ["setup"], validators: ["unit", "ci", "lint"] } },
  hooks: { setup: ENTER },
  validators: { ci: { ci: "hub" } },
});
const CANNOT_RUN = new Error("no branch");

/** A station that asks about failed validators and hands them to `fix`, with an exit hook for each result. */
const ASKING = machineOf({
  stations: {
    build: {
      validators: ["lint"],
      onValidatorFail: "halt",
      harnessHooks: ["notify", "cleanup"],
      next: { fail: "fix" },
    },
    fix: {},
  },
  hooks: { notify: { on: "exit", outcomes: ["halt"] }, cleanup: { on: "exit", outcomes: ["fail"] } },
});

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

describe("entering a station", () => {
  test("records every configured part as pending, in the order they run", async () => {
    /** The order is enter hooks, session, report hooks, validators, exit hooks, whatever order the hooks are listed in. */
    const env = bench();
    const build = { harnessHooks: ["notify", "push", "setup"], validators: ["unit", "lint"] };
    await env.start(machineOf({ stations: { build }, hooks: FULL_HOOKS }));
    assert.deepEqual(env.host.saves[0]?.parts?.["build"], [
      { kind: "hook", name: "setup", moment: "enter", position: 2, state: "pending" },
      { kind: "session", state: "pending" },
      { kind: "hook", name: "push", moment: "report", position: 1, state: "pending" },
      { kind: "validator", name: "unit", state: "pending" },
      { kind: "validator", name: "lint", state: "pending" },
      { kind: "hook", name: "notify", moment: "exit", position: 0, state: "pending" },
    ]);
  });

  test("shows the station itself as running while its parts are pending", async () => {
    /** The station runs from the moment it is entered. */
    const env = bench();
    await env.start(FULL);
    const first = env.host.saves[0];
    assert.deepEqual([first?.stations["build"], partsOf(first)], ["running", FULL_PENDING]);
  });

  test("records the session alone for a station with no hooks or validators", async () => {
    /** Every station has a session. */
    const env = bench();
    await env.start(machineOf({ stations: { build: {} } }));
    assert.deepEqual(partsOf(env.host.saves[0]), ["session pending"]);
  });

  test("records nothing for a station the run has not reached", async () => {
    /** A station gets its parts when it is entered. */
    const env = bench({ held: [AGENT], steps: ["works"] });
    await env.start(machineOf({ stations: { build: { next: { pass: "review" } }, review: {} } }));
    assert.deepEqual(Object.keys(env.latest().parts ?? {}), ["build"]);
  });

  test("keeps the parts of the station before it", async () => {
    /** The pane still shows what failed in an earlier station. */
    const env = bench({ steps: [PASS, PASS] });
    await env.start(machineOf({ stations: { build: { validators: ["unit"], next: { pass: "review" } }, review: {} } }));
    assert.deepEqual([partsOf(env.latest()), partsOf(env.latest(), "review")], [["session pass", "unit pass"], ["session pass"]]);
  });

  test("replaces the parts of the station's previous visit with pending ones", async () => {
    /** A station shows its latest visit only. */
    const env = bench({ steps: [PASS, PASS], exits: { lint: [1, 0] } });
    await env.start(FULL);
    assert.deepEqual(partsOf(env.host.saves.find(({ visits }) => visits["build"] === 2)), FULL_PENDING);
  });
});

describe("a harness hook's state", () => {
  for (const [index, moment] of [[0, "enter"], [2, "report"], [5, "exit"]] as const) {
    test(`goes from pending to running to pass on ${moment}`, async () => {
      /** A hook that exits 0 passed. */
      const env = bench();
      await env.start(FULL);
      assert.deepEqual(historyOf(env.host, index), ["pending", "running", "pass"]);
    });
  }

  test("is skipped for an enter hook that does not run on a continued session", async () => {
    /** The user sees that the hook was left out on purpose. */
    const env = bench({ steps: [ASK, PASS] });
    const hooks = { setup: { on: "enter", onResume: false }, check: ENTER } as const;
    await env.start(machineOf({ stations: { build: { harnessHooks: ["setup", "check"] } }, hooks }));
    await env.answer("Postgres");
    assert.deepEqual(partsOf(env.latest()), ["setup skipped", "check pass", "session pass"]);
  });

  test("is skipped for a report hook that does not match what the session reported", async () => {
    /** A hook runs on pass alone unless it says otherwise. */
    const env = bench({ steps: [FAIL] });
    const hooks = { push: REPORT, log: { on: "report", outcomes: ["fail"] } } as const;
    await env.start(machineOf({ stations: { build: { harnessHooks: ["push", "log"] } }, hooks }));
    assert.deepEqual(partsOf(env.latest()), ["session fail", "push skipped", "log pass"]);
  });

  test("is skipped for an exit hook that does not match the station's final outcome", async () => {
    /** The session passed, but the failed validator made the outcome a halt. */
    const env = bench({ exits: { lint: [1] } });
    const hooks = { publish: EXIT, notify: { on: "exit", outcomes: ["halt"] } } as const;
    const build = { validators: ["lint"], onValidatorFail: "halt", harnessHooks: ["publish", "notify"] } as const;
    await env.start(machineOf({ stations: { build }, hooks }));
    assert.deepEqual(partsOf(env.latest()), ["session pass", "lint fail", "publish skipped", "notify pass"]);
  });

  test("is kept apart for a hook the station lists twice", async () => {
    /** Each entry has its own settings, so each has its own state. */
    const env = bench({ steps: [FAIL] });
    const twice = ["log", { name: "log", outcomes: ["fail"] }] as const;
    await env.start(machineOf({ stations: { build: { harnessHooks: twice } }, hooks: { log: REPORT } }));
    assert.deepEqual(partsOf(env.latest()), ["session fail", "log skipped", "log pass"]);
  });

  for (const [moment, after] of [
    ["enter", ["hook fail", "session pass", "unit pass"]],
    ["report", ["session pass", "hook fail", "unit pass"]],
    ["exit", ["session pass", "unit pass", "hook fail"]],
  ] as const) {
    test(`is fail when its failure is ignored on ${moment}, and the other parts still run`, async () => {
      /** The failure is shown and the run goes on. */
      const env = bench({ exits: { hook: [1] } });
      const hooks = { hook: { on: moment, onFail: "ignore" } } as const;
      await env.start(machineOf({ stations: { build: { harnessHooks: ["hook"], validators: ["unit"] } }, hooks }));
      assert.deepEqual(partsOf(env.latest()), after);
    });
  }
});

describe("the session's state", () => {
  test("is running while the session works", async () => {
    /** The enter hooks are done and nothing after the session has started. */
    const env = bench({ steps: ["works"], held: [AGENT] });
    await env.start(FULL);
    assert.deepEqual(partsOf(env.latest()).slice(0, 3), ["setup pass", "session running", "push pending"]);
  });

  for (const [reply, state] of [[PASS, "pass"], [FAIL, "fail"], [ASK, "halt"]] as const) {
    test(`is ${state} once the session reports it`, async () => {
      /** The session's row shows what the session itself said. */
      const env = bench({ steps: [reply] });
      await env.start(machineOf({ stations: { build: {} } }));
      assert.deepEqual(historyOf(env.host, 0), ["pending", "running", state]);
    });
  }

  test("is saved before the first report hook has finished", async () => {
    /** A host that dies in the hook still knows that the session reported. */
    const env = bench({ held: ["push"] });
    await env.start(FULL);
    assert.deepEqual(partsOf(env.latest()).slice(1, 3), ["session pass", "push running"]);
  });
});

describe("a validator's state", () => {
  test("goes from pending to running to pass when it passes", async () => {
    /** Each validator is followed on its own. */
    const env = bench();
    await env.start(FULL);
    assert.deepEqual(historyOf(env.host, 3), ["pending", "running", "pass"]);
  });

  test("is pending until the one before it has finished", async () => {
    /** Validators run one at a time. */
    const env = bench({ held: ["unit"] });
    await env.start(FULL);
    assert.deepEqual(partsOf(env.latest()).slice(3, 5), ["unit running", "lint pending"]);
  });

  test("is fail when it rejects the work, and the ones after it still run", async () => {
    /** Every validator runs before the engine acts on a failure (ADR-0009). */
    const env = bench({ steps: [PASS, FAIL], exits: { unit: [1] } });
    await env.start(machineOf({ stations: { build: { validators: ["unit", "lint"], next: { fail: "fix" } }, fix: {} } }));
    assert.deepEqual(partsOf(env.latest()), ["session pass", "unit fail", "lint pass"]);
  });

  for (const [reply, state] of [[FAIL, "fail"], [ASK, "halt"]] as const) {
    test(`is skipped when the session reported ${state}`, async () => {
      /** Validators only judge a pass. */
      const env = bench({ steps: [reply] });
      await env.start(machineOf({ stations: { build: { validators: ["unit", "lint"] } } }));
      assert.deepEqual(partsOf(env.latest()), [`session ${state}`, "unit skipped", "lint skipped"]);
    });
  }

  test("is skipped at a station that runs no validators", async () => {
    /** A station set to yolo shows that its validators were left out. */
    const env = bench();
    await env.start(machineOf({ stations: { build: { validators: ["unit"], onValidatorFail: "yolo" } } }));
    assert.deepEqual(partsOf(env.latest()), ["session pass", "unit skipped"]);
  });
});

describe("the station's own state beside its parts", () => {
  test("stays running until the last exit hook has finished", async () => {
    /** The station is not done while a part of it works. */
    const env = bench({ held: ["notify"] });
    await env.start(FULL);
    assert.deepEqual([env.latest().stations["build"], partsOf(env.latest()).at(-1)], ["running", "notify running"]);
  });

  for (const [reply, outcome] of [[PASS, "pass"], [FAIL, "fail"], [ASK, "halt"]] as const) {
    test(`becomes ${outcome} once every part has finished`, async () => {
      /** The final outcome comes after the last part. */
      const env = bench({ steps: [reply] });
      const hooks = { notify: { on: "exit", outcomes: EVERY } } as const;
      await env.start(machineOf({ stations: { build: { harnessHooks: ["notify"] } }, hooks }));
      const first = env.host.saves.find(({ stations }) => stations["build"] === outcome);
      assert.deepEqual(partsOf(first), [`session ${outcome}`, "notify pass"]);
    });
  }
});

describe("a part that stops on a problem", () => {
  for (const moment of MOMENTS) {
    test(`is paused with its station when it is ${moment === "report" ? "a" : "an"} ${moment} hook`, async () => {
      /** The user sees which part to fix. */
      const env = bench({ exits: { hook: [1] } });
      await env.start(machineOf({ stations: { build: { harnessHooks: ["hook"] } }, hooks: { hook: { on: moment } } }));
      const hook = partsOf(env.latest()).find((part) => part.startsWith("hook"));
      assert.deepEqual([env.latest().stations["build"], hook], ["paused", "hook paused"]);
    });
  }

  for (const [what, error] of [
    ["cannot start", new Error("claude: command not found")],
    ["dies before it reports", new SessionDiedError("The session died", "session-1", "killed", [])],
  ] as const) {
    test(`is paused with its station when it is a session that ${what}`, async () => {
      /** Nothing after the session has run. */
      const env = bench({ steps: [error] });
      await env.start(FULL);
      const [, session, push] = partsOf(env.latest());
      assert.deepEqual([env.latest().stations["build"], session, push], ["paused", "session paused", "push pending"]);
    });
  }

  test("is paused with its station when it is a validator that cannot run", async () => {
    /** The validators around it keep the states they had. */
    const env = bench({ verdicts: [CANNOT_RUN] });
    await env.start(HUB_BUILD);
    assert.deepEqual(
      [env.latest().stations["build"], partsOf(env.latest())],
      ["paused", ["setup pass", "session pass", "unit pass", "ci paused", "lint pending"]],
    );
  });
});

describe("the parts of a run that is retried", () => {
  test("stay passed before a hook that broke, which runs again", async () => {
    /** Only the broken hook repeats. */
    const env = bench({ exits: { notify: [1, 0] } });
    await env.start(FULL);
    env.host.held.add("notify");
    await env.retry();
    assert.deepEqual(partsOf(env.latest()), [
      "setup pass",
      "session pass",
      "push pass",
      "unit pass",
      "lint pass",
      "notify running",
    ]);
  });

  test("stay passed before a session that broke, which works again", async () => {
    /** The enter hooks already let the session start. */
    const env = bench({ steps: [new SessionDiedError("The session died", "session-1", "killed", []), "works"], held: [AGENT] });
    await env.start(FULL);
    await env.retry();
    assert.deepEqual(partsOf(env.latest()).slice(0, 2), ["setup pass", "session running"]);
  });

  test("are pending again for every validator when one could not run", async () => {
    /** The fix may have changed what an earlier validator checked. */
    const env = bench({ verdicts: [CANNOT_RUN] });
    await env.start(HUB_BUILD);
    env.host.held.add("unit");
    await env.retry();
    assert.deepEqual(partsOf(env.latest()), ["setup pass", "session pass", "unit running", "ci pending", "lint pending"]);
  });
});

describe("the parts of a station that starts over", () => {
  for (const [what, setup, machine] of [
    ["an enter hook", { exits: { setup: [1, 0] } }, FULL],
    ["the session", { steps: [new Error("no command"), PASS] }, FULL],
    ["a validator", { verdicts: [CANNOT_RUN], steps: [PASS, PASS] }, HUB_BUILD],
    ["an exit hook", { exits: { notify: [1, 0] }, steps: [PASS, PASS] }, FULL],
  ] as const) {
    test(`are all pending again after ${what} broke`, async () => {
      /** The abandoned attempt leaves nothing behind. */
      const env = bench(setup);
      await env.start(machine);
      const before = env.host.saves.length;
      await env.retry(true);
      const states = env.host.saves[before]?.parts?.["build"]?.map(({ state }) => state) ?? [];
      assert.deepEqual([states.length > 0, [...new Set(states)]], [true, ["pending"]]);
    });
  }

  test("run from the enter hooks onward when a validator broke", async () => {
    /** The new session gets the setup its enter hooks do. */
    const env = bench({ verdicts: [CANNOT_RUN], steps: [PASS, PASS] });
    await env.start(HUB_BUILD);
    await env.retry(true);
    assert.deepEqual(env.host.commands, ["setup", "unit", "setup", "unit", "lint"]);
  });

  test("drop an ignored hook failure of the abandoned attempt", async () => {
    /** The hook passes the second time, so nothing failed. */
    const env = bench({ exits: { warn: [1, 0], push: [1, 0] }, steps: [PASS, PASS] });
    const hooks = { warn: { on: "report", onFail: "ignore" }, push: REPORT } as const;
    await env.start(machineOf({ stations: { build: { harnessHooks: ["warn", "push"] } }, hooks }));
    await env.retry(true);
    assert.deepEqual(partsOf(env.latest()), ["session pass", "warn pass", "push pass"]);
  });
});

describe("ending a run mid-station", () => {
  for (const [command, index, name] of [
    ["setup", 0, "setup"],
    [AGENT, 1, "session"],
    ["lint", 4, "lint"],
  ] as const) {
    test(`marks the running part as stopped when it is ${name}`, async () => {
      /** The user sees where the run was cut off. */
      const env = bench({ steps: [command === AGENT ? "works" : PASS], held: [command] });
      await env.start(FULL);
      await env.engine.end(env.latest().id);
      assert.deepEqual([env.latest().stations["build"], partsOf(env.latest())[index]], ["stopped", `${name} stopped`]);
    });
  }

  test("marks the paused part as stopped", async () => {
    /** Ending is the other way out of a pause. */
    const env = bench({ exits: { push: [1] } });
    await env.start(FULL);
    await env.engine.end(env.latest().id);
    assert.deepEqual([env.latest().stations["build"], partsOf(env.latest())[2]], ["stopped", "push stopped"]);
  });
});

describe("answering a halt about failed validators", () => {
  test("sets the station's exit hooks back to pending", async () => {
    /** They are picked again for the new outcome. */
    const env = bench({ exits: { lint: [1] }, steps: [PASS, PASS] });
    await env.start(ASKING);
    const before = env.host.saves.length;
    await env.answer("Fix the imports");
    assert.deepEqual(partsOf(env.host.saves[before]).slice(-2), ["notify pending", "cleanup pending"]);
  });

  test("skips an exit hook that ran for the halt but does not match the fail", async () => {
    /** The parts show what the last round ran. */
    const env = bench({ exits: { lint: [1] }, steps: [PASS, PASS] });
    await env.start(ASKING);
    await env.answer("Fix the imports");
    assert.deepEqual(partsOf(env.latest()), ["session pass", "lint fail", "notify skipped", "cleanup pass"]);
  });
});

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

describe("recovering a station whose session had reported", () => {
  for (const command of ["push", "lint", "notify"]) {
    test(`does not resume the session when the host died in ${command}`, async () => {
      /** The session has nothing left to do. */
      const env = bench({ held: [command], steps: [PASS, PASS] });
      await env.start(FULL);
      const next = env.reborn();
      const end = await next.recover();
      assert.deepEqual([end?.outcome, next.calls], ["pass", []]);
    });
  }

  test("runs the interrupted hook again and none of the hooks before it", async () => {
    /** It may be half done, and the ones before it are not. */
    const env = bench({ held: ["second"], steps: [PASS, PASS] });
    const build = { harnessHooks: ["first", "second", "third"] };
    await env.start(machineOf({ stations: { build }, hooks: { first: REPORT, second: REPORT, third: REPORT } }));
    const next = env.reborn();
    await next.recover();
    assert.deepEqual(next.host.commands, ["second", "third"]);
  });

  test("runs interrupted validators again from the first one", async () => {
    /** The ones that had passed are pending again. */
    const env = bench({ held: ["lint"], steps: [PASS, PASS] });
    await env.start(FULL);
    const next = env.reborn(["unit"]);
    await next.recover();
    assert.deepEqual(partsOf(next.latest()).slice(3, 5), ["unit running", "lint pending"]);
  });

  test("still hands the user's answer on when the host died in an exit hook", async () => {
    /** The answer was given once and must not be lost. */
    const env = bench({ exits: { lint: [1] }, steps: [PASS, PASS] });
    await env.start(ASKING);
    env.host.held.add("cleanup");
    await env.answer("Fix the imports");
    const next = env.reborn();
    await next.recover();
    assert.match(next.calls[0]?.prompt ?? "", /Fix the imports/);
  });

  test("still asks the session's question when the host died in an exit hook", async () => {
    /** The session asked before the host died. */
    const env = bench({ held: ["notify"], steps: [ASK, PASS] });
    const hooks = { notify: { on: "exit", outcomes: ["halt"] } } as const;
    await env.start(machineOf({ stations: { build: { harnessHooks: ["notify"] } }, hooks }));
    const end = await env.reborn().recover();
    assert.deepEqual([end?.outcome, end?.question], ["halt", "Which database?"]);
  });

  test("leaves the validators out when the host died right after the session reported fail", async () => {
    /** Validators only judge a pass, so they cannot turn the fail into one. */
    const env = bench({ steps: [FAIL, PASS] });
    await env.start(machineOf({ stations: { build: { validators: ["unit"] } } }));
    const next = env.rebornAt("session fail", "unit pending");
    const end = await next.recover();
    assert.deepEqual([end?.outcome, next.host.commands], ["fail", []]);
  });

  test("still acts on a failed validator when the host died right after its verdict", async () => {
    /** The failure had not reached the station's outcome yet. */
    const env = bench({ exits: { lint: [1] }, steps: [PASS, PASS] });
    await env.start(machineOf({ stations: { build: { validators: ["lint"], onValidatorFail: "halt" } } }));
    const next = env.rebornAt("session pass", "lint fail");
    next.host.exits.set("lint", [1]);
    const end = await next.recover();
    assert.equal(end?.outcome, "halt");
  });

  test("runs a broken hook again when the host died as its retry began", async () => {
    /** The hook was still paused in the stored run. */
    const env = bench({ exits: { notify: [1, 0] }, steps: [PASS, PASS] });
    await env.start(machineOf({ stations: { build: { harnessHooks: ["notify"] } }, hooks: { notify: EXIT } }));
    await env.retry();
    const next = env.rebornAt("session pass", "notify paused");
    await next.recover();
    assert.deepEqual(next.host.commands, ["notify"]);
  });
});

describe("recovering a station that died in an enter hook", () => {
  const TWO_ENTER = machineOf({
    stations: { build: { harnessHooks: ["first", "second"] } },
    hooks: { first: ENTER, second: ENTER },
  });

  test("carries on from that hook and starts the session when none had started", async () => {
    /** No agent work can be lost, so nobody has to be asked. */
    const env = bench({ held: ["second"] });
    await env.start(TWO_ENTER);
    const next = env.reborn();
    await next.recover();
    assert.deepEqual([next.host.commands, next.calls.map(({ kind }) => kind)], [["second"], ["run"]]);
  });

  test("carries on from that hook and sends the user's answer into the session", async () => {
    /** The hook before it had already run for this visit. */
    const env = bench({ steps: [ASK, PASS] });
    await env.start(TWO_ENTER);
    env.host.held.add("second");
    await env.answer("Postgres");
    const next = env.reborn();
    await next.recover();
    assert.deepEqual([next.host.commands, next.calls], [["second"], [{ kind: "resume", prompt: "Postgres" }]]);
  });
});

describe("recovering a session that was working", () => {
  test("shows the session as running again and keeps its enter hooks passed", async () => {
    /** The session picks up where it was. */
    const env = bench({ steps: ["works", "works"], held: [AGENT] });
    await env.start(FULL);
    const next = env.reborn([AGENT]);
    await next.recover();
    assert.deepEqual(partsOf(next.latest()).slice(0, 2), ["setup pass", "session running"]);
  });

  test("marks the session paused when its id was never recorded", async () => {
    /** Nobody knows what it did, so the user has to agree to start over. */
    const env = bench({ steps: ["never named"], held: [AGENT] });
    await env.start(FULL);
    const next = env.reborn();
    await next.recover();
    assert.deepEqual(partsOf(next.latest()).slice(0, 2), ["setup pass", "session paused"]);
  });
});

describe("recovering on a broken config", () => {
  const broken = (): Promise<RunnerTable> => Promise.reject(new Error("bad config"));

  for (const [command, index] of [["setup", 0], ["push", 2], ["lint", 4], ["notify", 5]] as const) {
    test(`marks ${command} paused when the host died in it`, async () => {
      /** The pause lands on the part that has not finished. */
      const env = bench({ held: [command] });
      await env.start(FULL);
      const next = env.reborn();
      await next.recover(broken);
      assert.equal(partsOf(next.latest())[index], `${command} paused`);
    });
  }

  test("runs the unfinished enter hook on a retry, before the session starts", async () => {
    /** The session must not start without its setup. */
    const env = bench({ held: ["setup"] });
    await env.start(machineOf({ stations: { build: { harnessHooks: ["setup"] } }, hooks: { setup: ENTER } }));
    const next = env.reborn();
    await next.recover(broken);
    await next.retry();
    assert.deepEqual([next.host.commands, next.calls.map(({ kind }) => kind)], [["setup"], ["run"]]);
  });

  test("runs the unfinished enter hook on a retry, before the answer is sent", async () => {
    /** The answer waits for the hook, as it did before the host died. */
    const env = bench({ steps: [ASK, PASS] });
    await env.start(machineOf({ stations: { build: { harnessHooks: ["setup"] } }, hooks: { setup: ENTER } }));
    env.host.held.add("setup");
    await env.answer("Postgres");
    const next = env.reborn();
    await next.recover(broken);
    await next.retry();
    assert.deepEqual([next.host.commands, next.calls], [["setup"], [{ kind: "resume", prompt: "Postgres" }]]);
  });

  for (const command of ["push", "lint", "notify"]) {
    test(`carries on from ${command} on a retry without resuming the session`, async () => {
      /** The session had reported before the host died. */
      const env = bench({ held: [command], steps: [PASS, PASS] });
      await env.start(FULL);
      const next = env.reborn();
      await next.recover(broken);
      const end = await next.retry();
      assert.deepEqual([end?.outcome, next.calls], ["pass", []]);
    });
  }

  test("starts the session on a retry when the host died before it had started", async () => {
    /** No agent work can be lost, so nobody has to agree to start over. */
    const env = bench({ steps: [PASS, PASS] });
    await env.start(machineOf({ stations: { build: { harnessHooks: ["setup"] } }, hooks: { setup: ENTER } }));
    const next = env.rebornAt("setup pass", "session pending");
    await next.recover(broken);
    await next.retry();
    assert.deepEqual(next.calls.map(({ kind }) => kind), ["run"]);
  });

  test("follows the outcome on a retry when the host died after the last part", async () => {
    /** Every part had finished, so no part runs again. */
    const env = bench({ steps: [PASS, PASS] });
    await env.start(machineOf({ stations: { build: {} } }));
    const next = env.rebornAt("session pass");
    await next.recover(broken);
    const end = await next.retry();
    assert.deepEqual([end?.outcome, next.calls, partsOf(next.latest())], ["pass", [], ["session pass"]]);
  });
});

describe("recovering a run stored without parts", () => {
  test("resumes its session and records parts from the next station on", async () => {
    /** A run stored by an older version has only its session to go by. */
    const env = bench({ steps: ["works", PASS, PASS], held: [AGENT] });
    await env.start(machineOf({ stations: { build: { next: { pass: "review" } }, review: {} } }));
    const next = env.reborn([], ({ parts: _parts, ...old }) => old);
    await next.recover();
    assert.deepEqual(
      [next.calls.map(({ kind }) => kind), partsOf(next.latest(), "review")],
      [["resume", "run"], ["session pass"]],
    );
  });
});

// ---------------------------------------------------------------------------
// The validator runner
// ---------------------------------------------------------------------------

describe("following validators as they run", () => {
  /** Run `unit`, which fails, and `lint`, which passes, and hand each progress report to `listen`. */
  async function follow(listen: (progress: ValidatorProgress, host: FakeHost) => Promise<void>, build = {}): Promise<void> {
    const host = new FakeHost();
    host.exits.set("unit", [1]);
    await runValidators({
      machine: machineOf({ stations: { build: { validators: ["unit", "lint"], ...build } } }),
      station: "build",
      host,
      versionControls: {},
      onProgress: (progress) => listen(progress, host),
    });
  }

  test("tells of every start and verdict in order", async () => {
    /** The caller can show each validator's state as it changes. */
    const told: ValidatorProgress[] = [];
    await follow(async (progress) => void told.push(progress));
    assert.deepEqual(told, [
      { validator: "unit", position: 0, state: "running" },
      { validator: "unit", position: 0, state: "fail" },
      { validator: "lint", position: 1, state: "running" },
      { validator: "lint", position: 1, state: "pass" },
    ]);
  });

  test("waits for the listener before a validator runs", async () => {
    /** The state is saved before the work it describes begins. */
    const ranBefore: string[][] = [];
    await follow(async (_progress, host) => {
      await turn();
      ranBefore.push([...host.commands]);
    });
    assert.deepEqual(ranBefore, [[], ["unit"], ["unit"], ["unit", "lint"]]);
  });
});

// ---------------------------------------------------------------------------
// The pane
// ---------------------------------------------------------------------------

const hookPart = (name: string, state: PartState, moment: HookMoment = "enter"): StationPart => ({
  kind: "hook",
  name,
  moment,
  position: 0,
  state,
});
const sessionPart = (state: PartState): StationPart => ({ kind: "session", state });
const validatorPart = (name: string, state: PartState): StationPart => ({ kind: "validator", name, state });

/** A run in `build`, with `review` after it, whose `build` has these parts. */
function paneRun(build: StationState, parts: readonly StationPart[], changes: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    id: "run-1",
    machine: machineOf({ stations: { build: {}, review: {} } }),
    inputs: {},
    status: "running",
    current: "build",
    enteredAt: 0,
    stations: { build, review: "pending" },
    visits: {},
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem: undefined,
    outcome: undefined,
    session: undefined,
    denied: {},
    parts: { build: parts },
    ...changes,
  };
}

const textsOf = (run: RunSnapshot): string[] => runSection(run, 0).rows.map(({ text }) => text);
const rowNamed = (run: RunSnapshot, text: string, now = 0): Row | undefined =>
  runSection(run, now).rows.find((row) => row.text === text);

/** One part in each way a finished visit can leave it. */
const MIXED = [
  hookPart("setup", "pass"),
  hookPart("warn", "fail"),
  sessionPart("pass"),
  validatorPart("unit", "pass"),
  validatorPart("lint", "fail"),
  hookPart("notify", "skipped", "exit"),
];
const ALL_ROWS = ["build", "  setup", "  warn", "  session", "  unit", "  lint", "  notify", "review"];
const FAILING_ROWS = ["build", "  warn", "  lint", "review"];

describe("the parts of an active station in the pane", () => {
  for (const [state, changes] of [
    ["running", { status: "running" }],
    ["paused", { status: "paused" }],
    ["halt", { status: "halted" }],
    ["stopped", { status: "ended", outcome: "stopped" }],
  ] as const) {
    test(`all show in order while the station is ${state}`, () => {
      /** The user sees every part of the station the run stands in, or was ended in. */
      assert.deepEqual(textsOf(paneRun(state, MIXED, changes)), ALL_ROWS);
    });
  }

  test("include the session of a station with no hooks or validators", () => {
    /** A bare station still shows what works in it. */
    assert.deepEqual(textsOf(paneRun("running", [sessionPart("running")])), ["build", "  session", "review"]);
  });

  for (const [state, symbol, colour, note] of [
    ["pending", "○", undefined, "not started"],
    ["pass", "✓", "#22c55e", "done"],
    ["fail", "✗", "#ef4444", "failed"],
    ["halt", "✗", "#ef4444", "halted"],
    ["paused", "‖", "#eab308", "paused"],
    ["stopped", "■", "#eab308", "stopped"],
    ["skipped", "-", undefined, "skipped"],
  ] as const) {
    test(`have the look of their state when ${state}`, () => {
      /** A part uses the symbols, colours and words the stations use, plus one for skipped. */
      const run = paneRun("running", [validatorPart("lint", state)]);
      assert.deepEqual(rowNamed(run, "  lint"), { symbol, colour, text: "  lint", note });
    });
  }

  test("show no timer on a running part", () => {
    /** Only the station's row counts up. */
    assert.equal(rowNamed(paneRun("running", [sessionPart("running")]), "  session", 65_000)?.note, "running");
  });

  test("turn a running part's symbol every second", () => {
    /** The spinner shows which part works. */
    const run = paneRun("running", [sessionPart("running")]);
    const symbols = [0, 1_000].map((now) => rowNamed(run, "  session", now)?.symbol);
    assert.deepEqual(symbols, ["⠋", "⠙"]);
  });

  test("show an ignored hook failure once", () => {
    /** The run also keeps what the hook printed, which adds no second row. */
    const run = paneRun("running", [hookPart("warn", "fail"), sessionPart("running")], {
      hookFailures: { build: [{ hook: "warn", printed: "no remote" }] },
    });
    assert.deepEqual(textsOf(run), ["build", "  warn", "  session", "review"]);
  });
});

describe("the parts of a station that is no longer active in the pane", () => {
  test("collapse to the failing ones once the run has moved on", () => {
    /** What went well takes no space. */
    const moved = { current: "review", stations: { build: "fail", review: "running" } } as const;
    assert.deepEqual(textsOf(paneRun("fail", MIXED, moved)), FAILING_ROWS);
  });

  for (const outcome of ["pass", "fail"] as const) {
    test(`collapse to the failing ones once the run ended in ${outcome}`, () => {
      /** The last station collapses too. */
      assert.deepEqual(textsOf(paneRun(outcome, MIXED, { status: "ended", outcome })), FAILING_ROWS);
    });
  }

  test("keep a failed session", () => {
    /** The session itself can be what failed. */
    const parts = [hookPart("setup", "pass"), sessionPart("fail"), validatorPart("unit", "skipped")];
    const run = paneRun("fail", parts, { status: "ended", outcome: "fail" });
    assert.deepEqual(textsOf(run), ["build", "  session", "review"]);
  });

  test("collapse to the failing ones when a visit limit ended the run", async () => {
    /** The failing validator is why the station kept coming back. */
    const env = bench({ exits: { lint: [1] }, steps: [PASS, PASS] });
    await env.start(machineOf({ stations: { build: { validators: ["unit", "lint"] } }, visitLimit: 2 }));
    assert.deepEqual(textsOf(env.latest()), ["build", "  lint"]);
  });
});

describe("a stored run with parts for only some stations in the pane", () => {
  test("shows a station without parts as its row alone", () => {
    /** A run started on an older version has no parts for the stations it had already left. */
    const run = paneRun("pass", [], {
      current: "review",
      stations: { build: "pass", review: "running" },
      parts: { review: [sessionPart("running")] },
    });
    assert.deepEqual(textsOf(run), ["build", "review", "  session"]);
  });
});

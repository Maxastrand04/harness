import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import { Engine } from "../engine/run.ts";
import type { ActiveRun, RunEnd } from "../engine/run.ts";
import type { StateMachine, StationDefinition } from "../engine/machine.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { claudeRunner } from "../runner/claude/claude.ts";
import { SessionFailedError } from "../runner/errors/session-failed.ts";
import type { ResumeRequest, RunnerTable, StationReport, StationRequest } from "../runner/runner.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds (PCR-0002).
// ---------------------------------------------------------------------------

/** Let everything that can move on without outside help do so. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await turn();
}

const never = <T,>(): Promise<T> => new Promise<T>(() => {});

class FakeHost implements Host {
  readonly snapshots = new Map<string, RunSnapshot>();
  /** Every shell command run, in order. */
  readonly commands: string[] = [];
  /** Shell commands that never exit. */
  readonly held = new Set<string>();
  /** What a command exits with. A command with no entry exits 0. */
  readonly exits = new Map<string, number>();
  currentTime = 0;

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.id, structuredClone(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return structuredClone(this.snapshots.get(id));
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return structuredClone([...this.snapshots.values()].find(({ status }) => status !== "ended"));
  }

  async sendProgress(): Promise<void> {}

  async readTextFile(): Promise<string> {
    throw new Error("the fake host holds no files");
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }

  startProcess(_command: string, args: readonly string[]): HostProcess {
    const script = args[1] ?? "";
    this.commands.push(script);
    const exited = this.held.has(script) ? never<number>() : Promise.resolve(this.exits.get(script) ?? 0);
    return {
      output: (async function* () {
        await exited;
      })(),
      exited,
      stop() {},
    };
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return this.currentTime;
  }

  /** The one run this host has stored. */
  get run(): RunSnapshot {
    const [run] = this.snapshots.values();
    assert.ok(run, "expected a stored run");
    return structuredClone(run);
  }

  /** The host after its program died and started again. Only what it stored is left. */
  restarted(): FakeHost {
    const host = new FakeHost();
    for (const [id, snapshot] of this.snapshots) host.snapshots.set(id, structuredClone(snapshot));
    return host;
  }
}

interface Call {
  readonly runner: string;
  readonly kind: "run" | "resume";
  readonly sessionId: string | undefined;
  readonly prompt: string;
  readonly model: string;
}

/** What one session does. `says` is the id it gives while it works, if it gives one. */
interface Step {
  readonly says: "own id" | "nothing" | { readonly id: string };
  readonly then: "works on" | Error | Pick<StationReport, "result" | "reason" | "question">;
}

const passes: Step = { says: "own id", then: { result: "pass", reason: "done", question: undefined } };
const asks: Step = { says: "own id", then: { result: "halt", reason: "needs input", question: "Which database?" } };
/** A session that has given its id and still works when the host dies. */
const working: Step = { says: "own id", then: "works on" };
/** A session whose id the host never got. */
const workingUnnamed: Step = { says: "nothing", then: "works on" };
const cannotResume: Step = { says: "nothing", then: new SessionFailedError("The session is gone", "No conversation found") };
/** A resume that another session answers. */
const answeredByAnother: Step = { says: { id: "stranger" }, then: passes.then };

/** Runners `fake` and `other`, whose sessions take the steps in turn. New sessions are `session-1`, `session-2` and so on. */
function fakeRunners(...steps: Step[]): { runners: RunnerTable; calls: Call[] } {
  const calls: Call[] = [];
  let sessions = 0;
  const act = async (request: StationRequest | ResumeRequest, ownId: string): Promise<StationReport> => {
    const step = steps.shift();
    if (step === undefined) throw new Error("ran out of scripted steps");
    const sessionId = typeof step.says === "object" ? step.says.id : ownId;
    if (step.says !== "nothing") request.onSession(sessionId);
    if (step.then === "works on") return never();
    if (step.then instanceof Error) throw step.then;
    return { ...step.then, sessionId, denied: [] };
  };
  const named = (runner: string): RunnerTable[string] => () => ({
    run(request) {
      calls.push({ runner, kind: "run", sessionId: undefined, prompt: request.prompt, model: request.model });
      sessions += 1;
      return act(request, `session-${sessions}`);
    },
    resume(request) {
      const { sessionId, prompt, model } = request;
      calls.push({ runner, kind: "resume", sessionId, prompt, model });
      return act(request, sessionId);
    },
    installed: async () => true,
    agentHookProblem: () => undefined,
    skillCall: (skill) => `run:${skill}`,
  });
  return { runners: { fake: named("fake"), other: named("other") }, calls };
}

function machine(stations: Record<string, Partial<StationDefinition>>, rest: Partial<StateMachine> = {}): StateMachine {
  const full = Object.entries(stations).map(([name, station]): [string, StationDefinition] => [
    name,
    { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...station },
  ]);
  return {
    name: "test-machine",
    start: full[0]?.[0] ?? "",
    defaultVisitLimit: 5,
    stations: Object.fromEntries(full),
    inputs: {},
    validators: {},
    ...rest,
  };
}

const PLAN = machine({ plan: {} });
const SETUP = "npm ci";
const CHECK = "npm test";
const HOOKED = machine({ plan: { harnessHooks: ["setup"] } }, { harnessHooks: { setup: { on: "enter", command: SETUP } } });

/** What each session of a test does before the host dies, and after. */
interface Script {
  readonly before: readonly Step[];
  readonly after?: readonly Step[];
}

/** Start a run, let it go as far as it can, and then have the host die and start again. */
async function killed({ before, after = [] }: Script, m: StateMachine = PLAN) {
  const { runners, calls } = fakeRunners(...before, ...after);
  const old = new FakeHost();
  const { id } = await new Engine(old, {}).start({ machine: m, inputs: {}, runners });
  await settle();
  assert.equal(old.run.status, "running", "expected the host to die mid-station");
  calls.length = 0;
  return { id, runners, calls, host: old.restarted() };
}

/** Halt a run on its question, answer it, and have the host die once the answered run can go no further. */
async function killedAfterAnswer({ before, after = [] }: Script, m: StateMachine, held: readonly string[]) {
  const { runners, calls } = fakeRunners(asks, ...before, ...after);
  const old = new FakeHost();
  const engine = new Engine(old, {});
  const { id, finished } = await engine.start({ machine: m, inputs: {}, runners });
  await finished;
  for (const command of held) old.held.add(command);
  await engine.answer({ id, answer: "Postgres", runners });
  await settle();
  assert.equal(old.run.status, "running", "expected the host to die mid-station");
  calls.length = 0;
  return { id, runners, calls, host: old.restarted() };
}

const recover = (host: FakeHost, runners: RunnerTable): Promise<ActiveRun | undefined> =>
  new Engine(host, {}).recover({ loadRunners: async () => runners });

/** Recover the host's run and wait until it stops. */
async function recoverToStop(host: FakeHost, runners: RunnerTable): Promise<RunEnd> {
  const active = await recover(host, runners);
  assert.ok(active, "expected a run to recover");
  return active.finished;
}

/** Retry the host's paused run and wait until it stops. */
async function retryToStop(host: FakeHost, runners: RunnerTable, startOver = false): Promise<RunEnd> {
  assert.equal(host.run.status, "paused");
  return (await new Engine(host, {}).retry({ id: host.run.id, startOver, runners })).finished;
}

const CONTINUE = /continue where you left off/i;

// ---------------------------------------------------------------------------

describe("recording a session while it works", () => {
  test("stores the session's id, runner and model before the session ends", async () => {
    /** A host that dies later can find the session, and knows what it runs on. */
    const { host } = await killed({ before: [working] }, machine({ plan: { runner: "other", model: "m2" } }));
    assert.deepEqual(host.run.session, { id: "session-1", runner: "other", model: "m2" });
  });

  test("stores the id of a later station's session", async () => {
    /** Every station can be found again, not only the first. */
    const m = machine({ plan: { next: { pass: "build" } }, build: {} });
    const { host } = await killed({ before: [passes, working] }, m);
    assert.equal(host.run.session?.id, "session-2");
  });
});

describe("a Claude session's id", () => {
  const opening = JSON.stringify({ type: "system", subtype: "init", cwd: "/work", session_id: "s1" });
  const answer = { result: "pass", reason: "done", question: null };
  const closing = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "s1",
    permission_denials: [],
    structured_output: answer,
  });
  const unknown = JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    session_id: "s1",
    startup_failure_reason: "resume_target_not_found",
    errors: ["No conversation found"],
  });

  /** A Claude runner whose processes print these lines in turn. One marked `open` never ends. */
  function claude(...outputs: { readonly lines: readonly string[]; readonly exit: number | "open" }[]) {
    const host = new FakeHost();
    host.startProcess = () => {
      const { lines, exit } = outputs.shift() ?? { lines: [], exit: 1 };
      const exited = exit === "open" ? never<number>() : Promise.resolve(exit);
      return {
        output: (async function* () {
          yield* lines;
          await exited;
        })(),
        exited,
        stop() {},
      };
    };
    const told: string[] = [];
    const request: StationRequest = {
      prompt: "Go.",
      model: "sonnet",
      allow: [],
      commands: [],
      agentHooks: [],
      onSession: (id) => void told.push(id),
    };
    const runner = claudeRunner({ allow: [], deny: [], extraFolders: [], budget: undefined })(host);
    return { runner, request, told };
  }

  test("is told while the session still works", async () => {
    /** The engine hears it from the first message, not from the report. */
    const { runner, request, told } = claude({ lines: [opening], exit: "open" });
    void runner.run(request);
    await settle();
    assert.deepEqual(told, ["s1"]);
  });

  test("is told while a resumed session still works", async () => {
    /** The engine learns that its message's session has started up again. */
    const { runner, request, told } = claude({ lines: [opening], exit: "open" });
    void runner.resume({ ...request, sessionId: "s1" });
    await settle();
    assert.deepEqual(told, ["s1"]);
  });

  test("is told once, though every message carries it", async () => {
    /** One session is one notice. */
    const { runner, request, told } = claude({ lines: [opening, closing], exit: 0 });
    await runner.run(request);
    assert.deepEqual(told, ["s1"]);
  });

  test("is told only by a resume that found its session", async () => {
    /** Claude's refusal repeats the id it was asked for, which starts no session. */
    const { runner, request, told } = claude({ lines: [unknown], exit: 1 }, { lines: [opening, closing], exit: 0 });
    await assert.rejects(runner.resume({ ...request, sessionId: "s1" }), SessionFailedError);
    await runner.resume({ ...request, sessionId: "s1" });
    assert.deepEqual(told, ["s1"]);
  });
});

describe("recovering a station whose session had started", () => {
  test("resumes the recorded session on the runner and model it had", async () => {
    /** The session that did the work goes on with it (ADR-0008). */
    const m = machine({ plan: { runner: "other", model: "m2" } });
    const { host, runners, calls } = await killed({ before: [working], after: [passes] }, m);
    await recoverToStop(host, runners);
    assert.deepEqual(
      calls.map(({ prompt, ...call }) => call),
      [{ runner: "other", kind: "resume", sessionId: "session-1", model: "m2" }],
    );
  });

  test("tells the session to continue where it left off", async () => {
    /** The session already holds its prompt, so it needs only a push. */
    const { host, runners, calls } = await killed({ before: [working], after: [passes] });
    await recoverToStop(host, runners);
    assert.match(calls[0]?.prompt ?? "", CONTINUE);
  });

  test("hands back the run's own id", async () => {
    /** The recovered run is the same run. */
    const { id, host, runners } = await killed({ before: [working], after: [passes] });
    assert.equal((await recover(host, runners))?.id, id);
  });

  test("goes on to the next station", async () => {
    /** The run carries on as if the host had never died. */
    const m = machine({ plan: { next: { pass: "build" } }, build: {} });
    const { host, runners } = await killed({ before: [working], after: [passes, passes] }, m);
    assert.deepEqual(await recoverToStop(host, runners), { outcome: "pass", station: "build", question: undefined });
  });

  test("does not count as a station visit", async () => {
    /** A crash never brings a run closer to its visit limit. */
    const { host, runners } = await killed({ before: [working], after: [passes] });
    await recoverToStop(host, runners);
    assert.deepEqual(host.run.visits, { plan: 1 });
  });

  test("is allowed on a station at its visit limit", async () => {
    /** The last allowed visit may still be finished. */
    const m = machine({ plan: { visitLimit: 1 } });
    const { host, runners } = await killed({ before: [working], after: [passes] }, m);
    assert.equal((await recoverToStop(host, runners)).outcome, "pass");
  });

  test("keeps the time the station was entered", async () => {
    /** The station's timer goes on from its real start (ADR-0029). */
    const { host, runners } = await killed({ before: [working], after: [working] });
    host.currentTime = 9_000;
    await recover(host, runners);
    await settle();
    assert.equal(host.run.enteredAt, 0);
  });

  test("does not run its enter hooks again", async () => {
    /** The hooks had already let the session start. */
    const { host, runners } = await killed({ before: [working], after: [passes] }, HOOKED);
    await recoverToStop(host, runners);
    assert.deepEqual(host.commands, []);
  });

  test("resumes the session when the host died during the validators", async () => {
    /** The stored run does not say the session had reported, so the session reports again. */
    const m = machine({ plan: { validators: ["tests"] } }, { validators: { tests: { command: CHECK } } });
    const { runners, calls } = fakeRunners(passes, passes);
    const old = new FakeHost();
    old.held.add(CHECK);
    await new Engine(old, {}).start({ machine: m, inputs: {}, runners });
    await settle();
    await recoverToStop(old.restarted(), runners);
    assert.deepEqual(calls.map(({ kind }) => kind), ["run", "resume"]);
  });

  test("works again when the host dies a second time", async () => {
    /** One crash does not use up the way back. */
    const { host, runners, calls } = await killed({ before: [working], after: [working, passes] });
    await recover(host, runners);
    await settle();
    await recoverToStop(host.restarted(), runners);
    assert.deepEqual(calls.map(({ sessionId }) => sessionId), ["session-1", "session-1"]);
  });
});

describe("recovering a station with no recorded session", () => {
  test("pauses the run in that station", async () => {
    /** Nobody knows how much a lost session did. */
    const { host, runners } = await killed({ before: [workingUnnamed] });
    assert.deepEqual(await recoverToStop(host, runners), { outcome: "paused", station: "plan", question: undefined });
  });

  test("starts no session on its own", async () => {
    /** A new session could redo or fight work the lost one pushed (ADR-0008). */
    const { host, runners, calls } = await killed({ before: [workingUnnamed] });
    await recoverToStop(host, runners);
    assert.deepEqual(calls, []);
  });

  test("pauses on the resume step", async () => {
    /** That is the step the pane and the main agent offer starting over on. */
    const { host, runners } = await killed({ before: [workingUnnamed] });
    await recoverToStop(host, runners);
    assert.equal(host.run.problem?.step, "resume");
  });

  test("says that starting over is the way on", async () => {
    /** A plain retry has nothing to resume, so the user is told what does work. */
    const { host, runners } = await killed({ before: [workingUnnamed] });
    await recoverToStop(host, runners);
    assert.match(host.run.problem?.printed ?? "", /start(ing)? over/i);
  });

  test("pauses again on a plain retry", async () => {
    /** The main agent may retry without asking, so a plain retry must not start afresh. */
    const { host, runners } = await killed({ before: [workingUnnamed], after: [passes] });
    await recoverToStop(host, runners);
    assert.equal((await retryToStop(host, runners)).outcome, "paused");
  });

  test("runs the station in a new session once started over", async () => {
    /** The user has agreed to a fresh start. */
    const { host, runners, calls } = await killed({ before: [workingUnnamed], after: [passes] });
    await recoverToStop(host, runners);
    await retryToStop(host, runners, true);
    assert.deepEqual(calls.map(({ kind }) => kind), ["run"]);
  });

  test("runs its enter hooks again once started over", async () => {
    /** The host may have died in the middle of one of them. */
    const { runners } = fakeRunners(passes);
    const old = new FakeHost();
    old.held.add(SETUP);
    await new Engine(old, {}).start({ machine: HOOKED, inputs: {}, runners });
    await settle();
    const host = old.restarted();
    await recoverToStop(host, runners);
    await retryToStop(host, runners, true);
    assert.deepEqual(host.commands, [SETUP]);
  });
});

describe("recovering a session that cannot be resumed", () => {
  for (const [what, step] of [
    ["the resume fails", cannotResume],
    ["another session answers", answeredByAnother],
  ] as const) {
    test(`pauses on the resume step when ${what}`, async () => {
      /** The run waits for someone instead of losing the session's work. */
      const { host, runners } = await killed({ before: [working], after: [step] });
      await recoverToStop(host, runners);
      assert.equal(host.run.problem?.step, "resume");
    });

    test(`sends the continue message to the same session on a retry after ${what}`, async () => {
      /** The cause may be fixed, and the session still holds the work. */
      const { host, runners, calls } = await killed({ before: [working], after: [step, passes] });
      await recoverToStop(host, runners);
      await retryToStop(host, runners);
      const { sessionId, prompt } = calls[1] ?? {};
      assert.deepEqual([sessionId, CONTINUE.test(prompt ?? "")], ["session-1", true]);
    });
  }

  test("runs a new session once started over", async () => {
    /** With the session gone for good, the user can agree to a fresh start. */
    const { host, runners, calls } = await killed({ before: [working], after: [cannotResume, passes] });
    await recoverToStop(host, runners);
    await retryToStop(host, runners, true);
    assert.deepEqual(calls.map(({ kind }) => kind), ["resume", "run"]);
  });
});

describe("recovering a station whose resumed session had not started", () => {
  test("sends the user's answer", async () => {
    /** The session never got the answer, and must not guess or ask again. */
    const { host, runners, calls } = await killedAfterAnswer({ before: [], after: [passes] }, HOOKED, [SETUP]);
    await recoverToStop(host, runners);
    assert.deepEqual(calls.map(({ prompt }) => prompt), ["Postgres"]);
  });

  test("runs its enter hooks again", async () => {
    /** The host died in the middle of one, so it may be half done. */
    const { host, runners } = await killedAfterAnswer({ before: [], after: [passes] }, HOOKED, [SETUP]);
    await recoverToStop(host, runners);
    assert.deepEqual(host.commands, [SETUP]);
  });

  test("sends the answer when the session was asked for but never came up", async () => {
    /** Only the session's own id shows that it got going. */
    const { host, runners, calls } = await killedAfterAnswer({ before: [workingUnnamed], after: [passes] }, PLAN, []);
    await recoverToStop(host, runners);
    assert.deepEqual(calls.map(({ prompt }) => prompt), ["Postgres"]);
  });

  test("sends the failed validators", async () => {
    /** The session learns what to fix, instead of being told to go on. */
    const m = machine({ plan: { validators: ["unit-checks"] } }, { validators: { "unit-checks": { command: CHECK } } });
    const { runners, calls } = fakeRunners(passes, workingUnnamed, passes);
    const old = new FakeHost();
    old.exits.set(CHECK, 1);
    await new Engine(old, {}).start({ machine: m, inputs: {}, runners });
    await settle();
    await recoverToStop(old.restarted(), runners);
    assert.match(calls[2]?.prompt ?? "", /unit-checks/);
  });

  test("tells the session to continue when it had started", async () => {
    /** It already has the answer, which is not sent twice. */
    const { host, runners, calls } = await killedAfterAnswer({ before: [working], after: [passes] }, PLAN, []);
    await recoverToStop(host, runners);
    assert.match(calls[0]?.prompt ?? "", CONTINUE);
  });

  test("still sends the answer on a retry after a broken config", async () => {
    /** Pausing on the config does not lose the answer. */
    const { host, runners, calls } = await killedAfterAnswer({ before: [workingUnnamed], after: [passes] }, PLAN, []);
    const active = await new Engine(host, {}).recover({ loadRunners: () => Promise.reject(new Error("bad config")) });
    await active?.finished;
    await retryToStop(host, runners);
    assert.deepEqual(calls.map(({ prompt }) => prompt), ["Postgres"]);
  });
});

describe("recovering when there is nothing to recover", () => {
  /** A host whose run was left halted, paused or ended, or that has none. */
  async function left(state: "halted" | "paused" | "ended" | "no run") {
    const step = { halted: asks, paused: cannotResume, ended: passes, "no run": passes }[state];
    const { runners, calls } = fakeRunners(step);
    const old = new FakeHost();
    if (state !== "no run") {
      await (await new Engine(old, {}).start({ machine: PLAN, inputs: {}, runners })).finished;
      assert.equal(old.run.status, state);
    }
    calls.length = 0;
    return { host: old.restarted(), runners, calls };
  }

  for (const state of ["halted", "paused", "ended", "no run"] as const) {
    test(`hands back nothing for ${state}`, async () => {
      /** The host learns that no run is on its way. */
      const { host, runners } = await left(state);
      assert.equal(await recover(host, runners), undefined);
    });
  }

  for (const state of ["halted", "paused", "ended"] as const) {
    test(`leaves a run that is ${state} as it was stored`, async () => {
      /** Such a run waits for the user or is over, and no process of it died. */
      const { host, runners } = await left(state);
      const before = host.run;
      await recover(host, runners);
      await settle();
      assert.deepEqual(host.run, before);
    });
  }

  test("does not read the config", async () => {
    /** A broken config is no concern of a host with nothing to recover. */
    const { host } = await left("halted");
    let reads = 0;
    const loadRunners = async (): Promise<RunnerTable> => {
      reads += 1;
      return {};
    };
    await new Engine(host, {}).recover({ loadRunners });
    assert.equal(reads, 0);
  });

  test("leaves a station the engine still has working", async () => {
    /** Its session is alive, so a resume would put two processes on it. */
    const { runners, calls } = fakeRunners(working, passes);
    const engine = new Engine(new FakeHost(), {});
    await engine.start({ machine: PLAN, inputs: {}, runners });
    await settle();
    await engine.recover({ loadRunners: async () => runners });
    await settle();
    assert.deepEqual(calls.map(({ kind }) => kind), ["run"]);
  });

  test("resumes the session once when asked twice at the same time", async () => {
    /** The second call finds the run working. */
    const { host, runners, calls } = await killed({ before: [working], after: [working, working] });
    const engine = new Engine(host, {});
    const loadRunners = async (): Promise<RunnerTable> => runners;
    await Promise.all([engine.recover({ loadRunners }), engine.recover({ loadRunners })]);
    await settle();
    assert.equal(calls.length, 1);
  });
});

describe("recovering on a config that no longer fits", () => {
  /** Recover on runners that cannot be loaded, and wait until the run stops. */
  async function onBrokenConfig(host: FakeHost): Promise<RunEnd | undefined> {
    const loadRunners = () => Promise.reject(new Error('No runner "fake" in config.json'));
    return (await new Engine(host, {}).recover({ loadRunners }))?.finished;
  }

  test("asks for the runners of the run's state machine", async () => {
    /** The host reads the config for the machine that is running. */
    const { host, runners } = await killed({ before: [working], after: [passes] });
    const asked: string[] = [];
    const loadRunners = async (name: string): Promise<RunnerTable> => {
      asked.push(name);
      return runners;
    };
    await new Engine(host, {}).recover({ loadRunners });
    assert.deepEqual(asked, ["test-machine"]);
  });

  test("pauses the run when the config is broken", async () => {
    /** A refusal would leave it marked as running with nothing at work (ADR-0027). */
    const { host } = await killed({ before: [working] });
    assert.equal((await onBrokenConfig(host))?.outcome, "paused");
  });

  test("keeps what is wrong with the config", async () => {
    /** Whoever fixes it sees the config's own problem. */
    const { host } = await killed({ before: [working] });
    await onBrokenConfig(host);
    assert.equal(host.run.problem?.printed, 'No runner "fake" in config.json');
  });

  test("continues the session on a retry once the config is fixed", async () => {
    /** The session is still there, and only the config was in the way. */
    const { host, runners, calls } = await killed({ before: [working], after: [passes] });
    await onBrokenConfig(host);
    await retryToStop(host, runners);
    const { sessionId, prompt } = calls[0] ?? {};
    assert.deepEqual([sessionId, CONTINUE.test(prompt ?? "")], ["session-1", true]);
  });

  test("pauses the run when a station's runner is missing", async () => {
    /** A runner taken out of the harness must not leave the run stuck. */
    const { host } = await killed({ before: [working] });
    assert.equal((await recoverToStop(host, {})).outcome, "paused");
  });

  test("pauses the run when a CI validator's module is missing", async () => {
    /** The same holds for the version control module. */
    const { runners } = fakeRunners(working);
    const old = new FakeHost();
    const m = machine({ plan: { validators: ["pipeline"] } }, { validators: { pipeline: { ci: "hub" } } });
    const hub = () => ({ requirement: "Be green.", commands: [], judge: async () => ({ passed: true }) as const });
    await new Engine(old, { hub }).start({ machine: m, inputs: {}, runners });
    await settle();
    assert.equal((await recoverToStop(old.restarted(), runners)).outcome, "paused");
  });
});

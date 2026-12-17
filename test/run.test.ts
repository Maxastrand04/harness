import { describe, test } from "node:test";
import assert from "node:assert/strict";

import type { Host, HostProcess } from "../host/host.ts";
import type { StateMachine, StationDefinition } from "../engine/machine.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import type {
  ResumeRequest,
  RunnerTable,
  StationReport,
  StationRequest,
} from "../runner/runner.ts";
import { answerRun, startRun } from "../engine/run.ts";
import type { Rejection, Verdict } from "../engine/handler.ts";
import { RESUME } from "../engine/machine.ts";
import { HARNESS_RULES } from "../engine/prompt.ts";
import { UnknownValidatorError } from "../engine/errors/unknown-validator.ts";
import { HeadMovedError } from "../engine/errors/head-moved.ts";
import { MissingInputError } from "../engine/errors/missing-input.ts";
import { NoHaltedRunError } from "../engine/errors/no-halted-run.ts";
import { RunInProgressError } from "../engine/errors/run-in-progress.ts";
import { UnknownInputError } from "../engine/errors/unknown-input.ts";
import { UnknownRunnerError } from "../engine/errors/unknown-runner.ts";
import { UnknownStationError } from "../engine/errors/unknown-station.ts";
import { UnknownVersionControlError } from "../engine/errors/unknown-version-control.ts";
import { NoBranchError } from "../vc/errors/no-branch.ts";
import type { VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

const BRANCH = "feature";
/** What every failing command prints, which no prompt may hold. */
const PRINTED = "AssertionError: 41 is not 42";

function ended(text: string, exit: number): HostProcess {
  return {
    output: (async function* () {
      yield text;
    })(),
    exited: Promise.resolve(exit),
    stop() {},
  };
}

class FakeHost implements Host {
  /** Every shell command run, in order. */
  readonly commands: string[] = [];
  /** What a command exits with, one per time it runs, the last one repeating. A command with no entry exits 0. */
  readonly exits = new Map<string, number[]>();
  readonly snapshots = new Map<string, RunSnapshot>();
  readonly saves: RunSnapshot[] = [];
  readonly progress: RunSnapshot[] = [];
  readonly heads = new Map<string, string>();
  progressFails = false;

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.branch, structuredClone(snapshot));
    this.saves.push(structuredClone(snapshot));
  }

  async loadSnapshot(branch: string): Promise<RunSnapshot | undefined> {
    const snapshot = this.snapshots.get(branch);
    return snapshot === undefined ? undefined : structuredClone(snapshot);
  }

  async headCommit(branch: string): Promise<string> {
    return this.heads.get(branch) ?? "c0";
  }

  async sendProgress(snapshot: RunSnapshot): Promise<void> {
    if (this.progressFails) throw new Error("pane is gone");
    this.progress.push(structuredClone(snapshot));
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

  startProcess(command: string, args: readonly string[]): HostProcess {
    const script = args[1];
    if (command !== "sh" || script === undefined) throw new Error(`the fake host cannot run "${command}"`);
    this.commands.push(script);
    const exits = this.exits.get(script) ?? [0];
    const exit = (exits.length > 1 ? exits.shift() : exits[0]) ?? 0;
    return ended(exit === 0 ? "" : PRINTED, exit);
  }

  async wait(): Promise<void> {}
}

interface Call {
  readonly runner: string;
  readonly kind: "run" | "resume";
  readonly prompt: string;
  readonly model: string;
  readonly allow: readonly string[];
  readonly commands: readonly string[];
  readonly sessionId: string | undefined;
}

type Reply = Omit<StationReport, "sessionId" | "denied"> & { readonly sessionId?: string };
type Step = Reply | Error | ((request: StationRequest | ResumeRequest) => Reply | Promise<Reply>);

const pass = (): Reply => ({ result: "pass", reason: "done", question: undefined });
const fail = (reason: string): Reply => ({ result: "fail", reason, question: undefined });
const halt = (question: string): Reply => ({ result: "halt", reason: "needs input", question });

/**
 * One scripted fake runner per name. Each run or resume takes the next step
 * from that runner's script. A new session gets the id `<runner>-<n>`, and a
 * resume reports the id it was asked for unless the step says otherwise.
 */
function fakeRunners(script: Record<string, Step[]>): { runners: RunnerTable; calls: Call[] } {
  const calls: Call[] = [];
  const runners: Record<string, RunnerTable[string]> = {};
  for (const [name, steps] of Object.entries(script)) {
    const queue = [...steps];
    let sessions = 0;
    const next = async (request: StationRequest | ResumeRequest): Promise<Reply> => {
      const step = queue.shift();
      if (step === undefined) throw new Error(`runner "${name}" ran out of scripted steps`);
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step(request) : step;
    };
    runners[name] = () => ({
      async run(request) {
        calls.push({ runner: name, kind: "run", ...request, sessionId: undefined });
        const reply = await next(request);
        sessions += 1;
        return { ...reply, denied: [], sessionId: reply.sessionId ?? `${name}-${sessions}` };
      },
      async resume(request) {
        calls.push({ runner: name, kind: "resume", ...request });
        const reply = await next(request);
        return { ...reply, denied: [], sessionId: reply.sessionId ?? request.sessionId };
      },
      async installed() {
        return true;
      },
    });
  }
  return { runners, calls };
}

type StationSpec = Partial<StationDefinition>;

/** A machine whose first station is the start, every station on runner `fake` and model `m1`. */
function machine(
  stations: Record<string, StationSpec>,
  defaultVisitLimit = 5,
  inputs: StateMachine["inputs"] = {},
): StateMachine {
  const names = Object.keys(stations);
  const full: Record<string, StationDefinition> = {};
  for (const name of names) {
    full[name] = { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...stations[name] };
  }
  return { name: "test-machine", start: names[0] ?? "", defaultVisitLimit, stations: full, inputs, validators: {} };
}

const HUB_REQUIREMENT = "Every hub pipeline must be green, so upload your work.";

/** A table whose one version control module, `hub`, gives this verdict or fails with this error. */
function hub(verdict: Verdict | Error = { passed: true }): VersionControlTable {
  return {
    hub: () => ({
      requirement: HUB_REQUIREMENT,
      commands: ["hub status"],
      async judge() {
        if (verdict instanceof Error) throw verdict;
        return verdict;
      },
    }),
  };
}

function start(
  m: StateMachine,
  host: FakeHost,
  runners: RunnerTable,
  inputs: Record<string, string> = {},
  versionControls: VersionControlTable = hub(),
) {
  return startRun({ machine: m, branch: BRANCH, inputs, host, runners, versionControls });
}

function answer(text: string, host: FakeHost, runners: RunnerTable, versionControls: VersionControlTable = hub()) {
  return answerRun({ branch: BRANCH, answer: text, host, runners, versionControls });
}

async function stored(host: FakeHost): Promise<RunSnapshot> {
  const snapshot = await host.loadSnapshot(BRANCH);
  assert.ok(snapshot, "expected a stored snapshot");
  return snapshot;
}

describe("starting a run", () => {
  test("the first snapshot saved names the start station as current", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await start(machine({ plan: {} }), host, runners);
    assert.equal(host.saves[0]?.current, "plan");
  });

  test("the first snapshot saved marks the start station as running", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await start(machine({ plan: {} }), host, runners);
    assert.equal(host.saves[0]?.stations["plan"], "running");
  });

  test("the start station runs on its runner with its model", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await start(machine({ plan: { model: "big" } }), host, runners);
    assert.deepEqual(calls.map((c) => [c.runner, c.kind, c.model]), [["fake", "run", "big"]]);
  });

  test("the prompt names the station's skill", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await start(machine({ plan: { skill: "architect-ticket" } }), host, runners);
    assert.match(calls[0]?.prompt ?? "", /architect-ticket/);
  });

  test("the prompt holds the first input's value", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { ticket: { required: true }, level: { required: true } });
    await start(m, host, runners, { ticket: "#42", level: "medium" });
    assert.match(calls[0]?.prompt ?? "", /#42/);
  });

  test("the prompt holds a later input's value", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { ticket: { required: true }, level: { required: true } });
    await start(m, host, runners, { ticket: "#42", level: "medium" });
    assert.match(calls[0]?.prompt ?? "", /medium/);
  });

  test("the prompt has no inputs section when the run has no inputs", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await start(machine({ plan: {} }), host, runners);
    assert.doesNotMatch(calls[0]?.prompt ?? "", /Inputs/);
  });

  test("the runner gets the station's allow-list additions", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await start(machine({ plan: { allow: ["Bash(npm test)"] } }), host, runners);
    assert.deepEqual(calls[0]?.allow, ["Bash(npm test)"]);
  });

  test("the snapshot records the session id the runner reported", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    await start(machine({ plan: {} }), host, runners);
    assert.equal((await stored(host)).session?.id, "fake-1");
  });

  test("the snapshot records the branch head at the start", async () => {
    const host = new FakeHost();
    host.heads.set(BRANCH, "abc123");
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    await start(machine({ plan: {} }), host, runners);
    assert.equal((await stored(host)).head, "abc123");
  });

  test("is allowed on a branch whose earlier run ended", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    await start(machine({ plan: {} }), host, runners);
    const end = await start(machine({ plan: {} }), host, runners);
    assert.equal(end.outcome, "pass");
  });
});

describe("a pass", () => {
  test("moves the run to the station the pass transition names", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    assert.match(calls[1]?.prompt ?? "", /build-skill/);
  });

  test("saves a snapshot with the next station current and running", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    assert.ok(host.saves.some((s) => s.current === "build" && s.stations["build"] === "running"));
  });

  test("sends a progress update once the run moves to the next station", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    assert.ok(host.progress.some((s) => s.current === "build"));
  });

  test("while a station runs, the stored snapshot names it as current", async () => {
    const host = new FakeHost();
    let seen: string | undefined;
    const { runners } = fakeRunners({
      fake: [
        pass(),
        async () => {
          seen = (await host.loadSnapshot(BRANCH))?.current;
          return pass();
        },
      ],
    });
    await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    assert.equal(seen, "build");
  });

  test("does not carry an earlier failure's reason past it", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("missing null check"), pass(), pass()] });
    const m = machine({ review: { next: { fail: "fix" } }, fix: { next: { pass: "ship" } }, ship: {} });
    await start(m, host, runners);
    assert.doesNotMatch(calls[2]?.prompt ?? "", /missing null check/);
  });
});

describe("a fail", () => {
  test("moves the run to the station the fail transition names", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("tests red"), pass()] });
    await start(machine({ review: { next: { fail: "fix" } }, fix: {} }), host, runners);
    assert.match(calls[1]?.prompt ?? "", /fix-skill/);
  });

  test("puts the failing station's reason into the next station's prompt", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("missing null check in parse"), pass()] });
    await start(machine({ review: { next: { fail: "fix" } }, fix: {} }), host, runners);
    assert.match(calls[1]?.prompt ?? "", /missing null check in parse/);
  });
});

describe("a halt", () => {
  test("ends startRun with a halt naming the station and its question", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    const end = await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    assert.deepEqual(end, { outcome: "halt", station: "plan", question: "which db?" });
  });

  test("runs no further station", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    assert.equal(calls.length, 1);
  });

  test("saves the snapshot as halted", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    await start(machine({ plan: {} }), host, runners);
    assert.equal((await stored(host)).status, "halted");
  });

  test("saves the question in the snapshot", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    await start(machine({ plan: {} }), host, runners);
    assert.equal((await stored(host)).question, "which db?");
  });

  test("asks with the reason when the station gave no question", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [{ result: "halt", reason: "no database set", question: undefined }] });
    const end = await start(machine({ plan: {} }), host, runners);
    assert.equal(end.question, "no database set");
  });

  test("sends the question in a progress update", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    await start(machine({ plan: {} }), host, runners);
    assert.equal(host.progress.at(-1)?.question, "which db?");
  });
});

describe("answering a halt", () => {
  test("resumes the halted station's session", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(machine({ plan: {} }), host, runners);
    await answer("postgres", host, runners);
    assert.deepEqual(calls.map((c) => [c.kind, c.sessionId]), [["run", undefined], ["resume", "fake-1"]]);
  });

  test("sends the answer into the resumed session", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(machine({ plan: {} }), host, runners);
    await answer("postgres", host, runners);
    assert.match(calls[1]?.prompt ?? "", /postgres/);
  });

  test("records every answer under the station that asked, oldest first", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), halt("which version?"), halt("sure?")] });
    await start(machine({ plan: {} }), host, runners);
    await answer("postgres", host, runners);
    await answer("17", host, runners);
    assert.deepEqual((await stored(host)).answers["plan"], ["postgres", "17"]);
  });

  test("follows the resumed station's pass transition", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass(), pass()] });
    await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    const end = await answer("postgres", host, runners);
    assert.deepEqual(end, { outcome: "pass", station: "build", question: undefined });
  });

  test("resumes on the runner and model the halted session ran on", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({
      fake: [fail("broken"), pass()],
      strong: [halt("which db?"), pass()],
    });
    const m = machine({
      build: { rerunRunner: "strong", rerunModel: "m2", next: { fail: "fix" } },
      fix: { next: { pass: "build" } },
    });
    await start(m, host, runners);
    await answer("postgres", host, runners);
    const resume = calls.find((c) => c.kind === "resume");
    assert.deepEqual([resume?.runner, resume?.model, resume?.sessionId], ["strong", "m2", "strong-1"]);
  });

  test("resumes with the station's allow-list additions", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(machine({ plan: { allow: ["Bash(npm test)"] } }), host, runners);
    await answer("postgres", host, runners);
    assert.deepEqual(calls[1]?.allow, ["Bash(npm test)"]);
  });

  test("is refused while the run is still going", async () => {
    const host = new FakeHost();
    let refusal: unknown;
    const { runners } = fakeRunners({
      fake: [
        async () => {
          refusal = await answer("postgres", host, runners).catch((error: unknown) => error);
          return pass();
        },
      ],
    });
    await start(machine({ plan: {} }), host, runners);
    assert.ok(refusal instanceof NoHaltedRunError);
  });

  test("is refused when the branch has no run", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [] });
    await assert.rejects(answer("postgres", host, runners), NoHaltedRunError);
  });

  test("is refused when the run has ended", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await start(machine({ plan: {} }), host, runners);
    await assert.rejects(answer("postgres", host, runners), NoHaltedRunError);
  });

  test("is refused when the branch head moved since the snapshot", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(machine({ plan: {} }), host, runners);
    host.heads.set(BRANCH, "hand-made-commit");
    await assert.rejects(answer("postgres", host, runners), HeadMovedError);
  });

  test("is not refused when a station itself moved the head", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({
      fake: [
        () => {
          host.heads.set(BRANCH, "station-commit");
          return halt("which db?");
        },
        pass(),
      ],
    });
    await start(machine({ plan: {} }), host, runners);
    const end = await answer("postgres", host, runners);
    assert.equal(end.outcome, "pass");
  });

  test("is refused when the runner table lacks the halted session's runner", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    await start(machine({ plan: {} }), host, runners);
    const { runners: other } = fakeRunners({ elsewhere: [] });
    await assert.rejects(answer("postgres", host, other), UnknownRunnerError);
  });
});

describe("a resume the runner cannot continue", () => {
  test("ends the run as a halt when the resume throws", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), new Error("No conversation found")] });
    await start(machine({ plan: {} }), host, runners);
    const end = await answer("postgres", host, runners);
    assert.deepEqual([end.outcome, end.station], ["halt", "plan"]);
  });

  test("ends the run as a halt when the resume reports a different session id", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), { ...pass(), sessionId: "fresh-session" }] });
    await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    const end = await answer("postgres", host, runners);
    assert.deepEqual([end.outcome, end.station], ["halt", "plan"]);
  });

  test("the halt for a resume that throws says the session could not resume", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), new Error("No conversation found")] });
    await start(machine({ plan: {} }), host, runners);
    const end = await answer("postgres", host, runners);
    assert.match(end.question ?? "", /resume.*fake-1/);
  });

  test("the halt for a resume with a different session id says so", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), { ...pass(), sessionId: "fresh-session" }] });
    await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    const end = await answer("postgres", host, runners);
    assert.match(end.question ?? "", /fresh-session/);
  });

  test("the halt carries what the resume rejected with when it is not an Error", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({
      fake: [halt("which db?"), () => Promise.reject("session pruned")],
    });
    await start(machine({ plan: {} }), host, runners);
    const end = await answer("postgres", host, runners);
    assert.match(end.question ?? "", /session pruned/);
  });

  test("leaves the run ended, so it takes no further answer", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), new Error("No conversation found")] });
    await start(machine({ plan: {} }), host, runners);
    await answer("postgres", host, runners);
    assert.equal((await stored(host)).status, "ended");
  });
});

describe("an outcome with no transition", () => {
  test("ends the run with pass when a pass has nowhere to go", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const end = await start(machine({ plan: {} }), host, runners);
    assert.deepEqual(end, { outcome: "pass", station: "plan", question: undefined });
  });

  test("ends the run with fail when a fail has nowhere to go", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("broken")] });
    const end = await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    assert.deepEqual(end, { outcome: "fail", station: "plan", question: undefined });
  });

  test("saves the snapshot as ended with that outcome", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("broken")] });
    await start(machine({ plan: {} }), host, runners);
    const snapshot = await stored(host);
    assert.deepEqual([snapshot.status, snapshot.outcome], ["ended", "fail"]);
  });
});

// ---------------------------------------------------------------------------
// Visit limits (ADR-0004)
// ---------------------------------------------------------------------------

describe("visit limits", () => {
  const loop = (limit: StationSpec) => machine({ implement: { next: { fail: "implement" }, ...limit } });

  test("entering a station past its limit ends the run as a halt", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red"), fail("red")] });
    const end = await start(loop({ visitLimit: 2 }), host, runners);
    assert.deepEqual([end.outcome, end.station], ["halt", "implement"]);
  });

  test("the limit halt's question names the station", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red"), fail("red")] });
    const end = await start(loop({ visitLimit: 2 }), host, runners);
    assert.match(end.question ?? "", /implement/);
  });

  test("the limit halt's question names the limit", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red"), fail("red"), fail("red")] });
    const end = await start(loop({ visitLimit: 3 }), host, runners);
    assert.match(end.question ?? "", /\b3\b/);
  });

  test("the station is not run past its limit", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), fail("red"), fail("red")] });
    await start(loop({ visitLimit: 2 }), host, runners);
    assert.equal(calls.length, 2);
  });

  test("a station without its own limit uses the machine's default", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), fail("red"), fail("red"), fail("red")] });
    await start(machine({ implement: { next: { fail: "implement" } } }, 3), host, runners);
    assert.equal(calls.length, 3);
  });

  test("a station's own limit wins over the machine's default", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), fail("red"), fail("red")] });
    await start(machine({ implement: { visitLimit: 1, next: { fail: "implement" } } }, 3), host, runners);
    assert.equal(calls.length, 1);
  });

  test("a limit of zero ends the run before the station runs", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const end = await start(machine({ plan: { visitLimit: 0 } }), host, runners);
    assert.deepEqual([end.outcome, calls.length], ["halt", 0]);
  });

  test("a run ended by a limit takes no answer", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red")] });
    await start(loop({ visitLimit: 1 }), host, runners);
    await assert.rejects(answer("try again", host, runners), NoHaltedRunError);
  });

  test("resuming a halted station counts as a visit to it", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(machine({ plan: { visitLimit: 1 } }), host, runners);
    const end = await answer("postgres", host, runners);
    assert.deepEqual([end.outcome, calls.length], ["halt", 1]);
  });

  test("the snapshot counts each entry of a station", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red"), fail("red"), halt("stuck?")] });
    await start(loop({ visitLimit: 5 }), host, runners);
    assert.equal((await stored(host)).visits["implement"], 3);
  });
});

// ---------------------------------------------------------------------------
// Rerun runner and model
// ---------------------------------------------------------------------------

describe("re-entering a station", () => {
  test("after it failed, runs on its rerun runner and rerun model", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), pass()], strong: [pass()] });
    const m = machine({
      build: { rerunRunner: "strong", rerunModel: "m2", next: { fail: "fix" } },
      fix: { next: { pass: "build" } },
    });
    await start(m, host, runners);
    assert.deepEqual([calls[2]?.runner, calls[2]?.model], ["strong", "m2"]);
  });

  test("after it failed, with only a rerun model, keeps its runner and uses that model", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), pass()] });
    await start(machine({ build: { rerunModel: "m2", next: { fail: "build" } } }), host, runners);
    assert.deepEqual([calls[1]?.runner, calls[1]?.model], ["fake", "m2"]);
  });

  test("after it failed, with no rerun settings, uses its own runner and model", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), pass()] });
    await start(machine({ build: { next: { fail: "build" } } }), host, runners);
    assert.deepEqual([calls[1]?.runner, calls[1]?.model], ["fake", "m1"]);
  });

  test("after it passed, uses its own runner even when it has a rerun runner", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass(), fail("red"), pass(), pass()], strong: [pass()] });
    const m = machine({
      build: { rerunRunner: "strong", next: { pass: "review" } },
      review: { next: { fail: "build" } },
    });
    await start(m, host, runners);
    assert.equal(calls[2]?.runner, "fake");
  });
});

// ---------------------------------------------------------------------------
// Refusals at start
// ---------------------------------------------------------------------------

describe("starting a run is refused", () => {
  test("when a station names a runner the table lacks", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await assert.rejects(start(machine({ plan: { runner: "ghost" } }), host, runners), UnknownRunnerError);
  });

  test("when a station names a rerun runner the table lacks", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await assert.rejects(start(machine({ plan: { rerunRunner: "ghost" } }), host, runners), UnknownRunnerError);
  });

  test("before saving any snapshot, when a runner is unknown", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    // The test above checks the error. This one only checks what reached the host.
    await start(machine({ plan: { runner: "ghost" } }), host, runners).catch(() => {});
    assert.equal(host.saves.length, 0);
  });

  test("when a required input has no value", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { ticket: { required: true } });
    await assert.rejects(start(m, host, runners, {}), MissingInputError);
  });

  test("the refusal of a missing required input names the input", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { ticket: { required: true } });
    await assert.rejects(start(m, host, runners, {}), (error: unknown) => error instanceof MissingInputError && error.input === "ticket");
  });

  test("when the run has an input the machine does not declare", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { ticket: { required: true } });
    await assert.rejects(start(m, host, runners, { ticket: "#5", colour: "red" }), UnknownInputError);
  });

  test("the refusal of an undeclared input names the input", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { ticket: { required: true } });
    await assert.rejects(
      start(m, host, runners, { ticket: "#5", colour: "red" }),
      (error: unknown) => error instanceof UnknownInputError && error.input === "colour",
    );
  });

  test("a run with an undeclared input starts no station", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { ticket: { required: true } });
    await start(m, host, runners, { ticket: "#5", colour: "red" }).catch(() => {});
    assert.equal(calls.length, 0);
  });

  test("before saving any snapshot, when a required input has no value", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { ticket: { required: true } });
    await start(m, host, runners, {}).catch(() => {});
    assert.equal(host.saves.length, 0);
  });

  test("when the start station is not in the machine", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = { ...machine({ plan: {} }), start: "ghost" };
    await assert.rejects(start(m, host, runners), UnknownStationError);
  });

  test("when a station's next names a station not in the machine", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red")] });
    await assert.rejects(start(machine({ plan: { next: { fail: "ghost" } } }), host, runners), UnknownStationError);
  });

  test("before saving any snapshot, when a station is unknown", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await start(machine({ plan: { next: { pass: "ghost" } } }), host, runners).catch(() => {});
    assert.equal(host.saves.length, 0);
  });

  test("when the branch has a halted run", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(machine({ plan: {} }), host, runners);
    await assert.rejects(start(machine({ plan: {} }), host, runners), RunInProgressError);
  });

  test("when the branch's run is still going", async () => {
    const host = new FakeHost();
    let refusal: unknown;
    const { runners } = fakeRunners({
      fake: [
        async () => {
          refusal = await start(machine({ plan: {} }), host, runners).catch((error: unknown) => error);
          return pass();
        },
      ],
    });
    await start(machine({ plan: {} }), host, runners);
    assert.ok(refusal instanceof RunInProgressError);
  });

  test("when a station names a validator the machine does not define", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = validated({ build: { validators: ["nope"] } });
    await assert.rejects(start(m, new FakeHost(), runners), UnknownValidatorError);
  });
});

describe("starting a run with declared inputs", () => {
  test("is allowed without an optional input", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { notes: { required: false } });
    const end = await start(m, host, runners, {});
    assert.equal(end.outcome, "pass");
  });

  test("a run without an optional input starts its first station", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: {} }, 5, { ticket: { required: true }, notes: { required: false } });
    await start(m, host, runners, { ticket: "#5" });
    assert.equal(calls[0]?.kind, "run");
  });
});

describe("a new session the runner cannot start", () => {
  test("ends the run as a halt in that station", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [new Error("claude: command not found")] });
    const end = await start(machine({ plan: {} }), host, runners);
    assert.deepEqual([end.outcome, end.station], ["halt", "plan"]);
  });

  test("says in the halt that the station could not start", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [new Error("claude: command not found")] });
    const end = await start(machine({ plan: {} }), host, runners);
    assert.match(end.question ?? "", /claude: command not found/);
  });

  test("leaves the run ended, so a new run can start on the branch", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [new Error("claude: command not found"), pass()] });
    await start(machine({ plan: {} }), host, runners);
    const end = await start(machine({ plan: {} }), host, runners);
    assert.equal(end.outcome, "pass");
  });
});

describe("a progress update that fails to send", () => {
  test("does not stop the run", async () => {
    const host = new FakeHost();
    host.progressFails = true;
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const end = await start(machine({ plan: { next: { pass: "build" } }, build: {} }), host, runners);
    assert.deepEqual([end.outcome, end.station], ["pass", "build"]);
  });
});

// ---------------------------------------------------------------------------
// Validators (ADR-0009, ADR-0020)
// ---------------------------------------------------------------------------

/** A machine with two command validators and a CI validator for its stations to name. */
function validated(stations: Record<string, StationSpec>): StateMachine {
  const validators = { "unit-checks": { command: "npm test" }, style: { command: "npm run lint" }, pipeline: { ci: "hub" } };
  return { ...machine(stations), validators };
}

/** `build`, judged by `npm test`, then `review`, with `fix` as the fixer. */
function withFixer(build: StationSpec = {}): StateMachine {
  return validated({
    build: { validators: ["unit-checks"], next: { pass: "review", fail: "fix" }, ...build },
    review: {},
    fix: {},
  });
}

/** A host on which `npm test` exits 17 every time. */
function hostWithRedTests(): FakeHost {
  const host = new FakeHost();
  host.exits.set("npm test", [17]);
  return host;
}

/** A host on which `npm test` exits 17 once, then 0. */
function hostWithOneRedRun(): FakeHost {
  const host = new FakeHost();
  host.exits.set("npm test", [17, 0]);
  return host;
}

/** Run `withFixer` with red tests and give back the prompt `fix` got. */
async function fixerPrompt(): Promise<string> {
  const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
  await start(withFixer(), hostWithRedTests(), runners);
  return calls[1]?.prompt ?? "";
}

/** Halt a machine on red tests, answer, and give back every call the runner got. */
async function answeredValidatorHalt(next: StationDefinition["next"]): Promise<Call[]> {
  const host = hostWithOneRedRun();
  const { runners, calls } = fakeRunners({ fake: [pass(), pass(), pass()] });
  await start(withFixer({ onValidatorFail: "halt", next }), host, runners);
  await answer("the date test is wrong", host, runners);
  return calls;
}

/** Run `withFixer` halting on red tests, and give back where the run stopped. */
function haltedOnRedTests(host: FakeHost = hostWithRedTests()) {
  const { runners } = fakeRunners({ fake: [pass(), pass()] });
  return start(withFixer({ onValidatorFail: "halt" }), host, runners);
}

describe("a station that reports pass", () => {
  test("has its validators' commands run in the order it names them", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await start(validated({ build: { validators: ["style", "unit-checks"] } }), host, runners);
    assert.deepEqual(host.commands, ["npm run lint", "npm test"]);
  });

  test("moves on along its pass transition when every validator passes", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await start(withFixer(), host, runners);
    assert.deepEqual([host.commands, calls[1]?.prompt.includes("review-skill")], [["npm test"], true]);
  });

  test("has its later validators run even when an earlier one fails", async () => {
    const host = hostWithRedTests();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    await start(withFixer({ validators: ["unit-checks", "style"] }), host, runners);
    assert.deepEqual(host.commands, ["npm test", "npm run lint"]);
  });

  test("with onValidatorFail set to yolo moves on with no validator run", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const m = validated({
      build: { validators: ["unit-checks"], onValidatorFail: "yolo", next: { pass: "review" } },
      review: { validators: ["style"] },
    });
    await start(m, host, runners);
    assert.deepEqual(host.commands, ["npm run lint"]);
  });

  test("passes its command validators in a folder where no git process can start", async () => {
    const host = new FakeHost();
    const startProcess = host.startProcess.bind(host);
    host.startProcess = (command, args) => {
      if (command === "git") throw new Error("git cannot start");
      return startProcess(command, args);
    };
    const { runners } = fakeRunners({ fake: [pass()] });
    const end = await start(validated({ build: { validators: ["unit-checks", "style"] } }), host, runners);
    assert.deepEqual([end.outcome, host.commands], ["pass", ["npm test", "npm run lint"]]);
  });

  test("ends the run as a halt when its validators cannot run", async () => {
    const host = new FakeHost();
    host.startProcess = () => {
      throw new Error("no shell");
    };
    const { runners } = fakeRunners({ fake: [pass()] });
    const end = await start(validated({ build: { validators: ["unit-checks"] } }), host, runners);
    assert.deepEqual([end.outcome, end.question?.includes("no shell")], ["halt", true]);
  });
});

describe("a station that does not report pass", () => {
  test("has no validator run when it reports fail", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("stuck"), pass()] });
    const m = validated({
      build: { validators: ["unit-checks"], next: { fail: "fix" } },
      fix: { validators: ["style"] },
    });
    await start(m, host, runners);
    assert.deepEqual(host.commands, ["npm run lint"]);
  });

  test("has no validator run when it reports halt, only once it passes", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(validated({ build: { validators: ["unit-checks"] } }), host, runners);
    const beforeAnswer = [...host.commands];
    await answer("Postgres", host, runners);
    assert.deepEqual([beforeAnswer, host.commands], [[], ["npm test"]]);
  });
});

describe("a validator failure with a fixer", () => {
  test("starts the fixer in a new session", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await start(withFixer(), hostWithRedTests(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.prompt.includes("fix-skill")], ["run", true]);
  });

  test("tells the fixer the validator's name", async () => {
    assert.match(await fixerPrompt(), /unit-checks/);
  });

  test("tells the fixer about every validator that failed", async () => {
    const host = hostWithRedTests();
    host.exits.set("npm run lint", [2]);
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await start(withFixer({ validators: ["unit-checks", "style"] }), host, runners);
    assert.match(calls[1]?.prompt ?? "", /npm test[^]*npm run lint/);
  });

  test("never copies what the validator printed into the prompt", async () => {
    const prompt = await fixerPrompt();
    assert.deepEqual([prompt.includes("npm test"), prompt.includes(PRINTED)], [true, false]);
  });

  test("marks the station as failed in the snapshot", async () => {
    const host = hostWithRedTests();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    await start(withFixer(), host, runners);
    assert.equal((await stored(host)).stations["build"], "fail");
  });

  test("puts the station on its rerun model when the run comes back to it", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass(), pass()] });
    const m = validated({
      build: { validators: ["unit-checks"], rerunModel: "big", next: { fail: "fix" } },
      fix: { next: { pass: "build" } },
    });
    await start(m, hostWithOneRedRun(), runners);
    assert.deepEqual(calls.map((c) => c.model), ["m1", "m1", "big"]);
  });
});

describe("a fail transition set to resume", () => {
  const resuming = () => validated({ build: { validators: ["unit-checks"], next: { fail: RESUME } } });

  test("continues the same session after a validator failure", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await start(resuming(), hostWithOneRedRun(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });

  test("sends the failures into the session", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await start(resuming(), hostWithOneRedRun(), runners);
    assert.match(calls[1]?.prompt ?? "", /npm test/);
  });

  test("follows the pass transition once the validators pass", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass(), pass()] });
    await start(withFixer({ next: { pass: "review", fail: RESUME } }), hostWithOneRedRun(), runners);
    assert.match(calls[2]?.prompt ?? "", /review-skill/);
  });

  test("counts each resume as a visit, so the visit limit ends the run", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass(), pass()] });
    const m = validated({ build: { validators: ["unit-checks"], next: { fail: RESUME }, visitLimit: 2 } });
    const end = await start(m, hostWithRedTests(), runners);
    assert.deepEqual([end.outcome, calls.length], ["halt", 2]);
  });

  test("continues the same session when the station itself reports fail", async () => {
    const { runners, calls } = fakeRunners({ fake: [fail("half done"), pass()] });
    await start(machine({ build: { next: { fail: RESUME } } }), new FakeHost(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });
});

describe("a validator failure with no fail transition", () => {
  test("a validator failure with no fail transition continues the same session", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await start(validated({ build: { validators: ["unit-checks"] } }), hostWithOneRedRun(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });
});

describe("a validator failure with onValidatorFail set to halt", () => {
  test("stops the run in that station as a halt", async () => {
    const end = await haltedOnRedTests();
    assert.deepEqual([end.outcome, end.station], ["halt", "build"]);
  });

  test("names the failed validator in the question", async () => {
    assert.match((await haltedOnRedTests()).question ?? "", /unit-checks/);
  });

  test("leaves the run waiting for an answer", async () => {
    const host = hostWithRedTests();
    await haltedOnRedTests(host);
    assert.equal((await stored(host)).status, "halted");
  });

  test("saves the failure it asks about in the snapshot", async () => {
    const host = hostWithRedTests();
    await haltedOnRedTests(host);
    assert.deepEqual((await stored(host)).haltedOn, [
      { validator: "unit-checks", reason: "The command `npm test` exited 17", commands: ["npm test"] },
    ]);
  });
});

describe("answering a validator halt", () => {
  test("starts the fixer the fail transition names", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: "fix" });
    assert.deepEqual([calls[1]?.kind, calls[1]?.prompt.includes("fix-skill")], ["run", true]);
  });

  test("gives the fixer the answer", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: "fix" });
    assert.match(calls[1]?.prompt ?? "", /the date test is wrong/);
  });

  test("gives the fixer the failure", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: "fix" });
    assert.match(calls[1]?.prompt ?? "", /npm test/);
  });

  test("continues the same session when the fail transition is resume", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: RESUME });
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });

  test("gives a resumed session the answer and the failure", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: RESUME });
    const message = calls[1]?.prompt ?? "";
    assert.deepEqual([message.includes("the date test is wrong"), message.includes("npm test")], [true, true]);
  });

  test("continues the same session when there is no fail transition", async () => {
    const calls = await answeredValidatorHalt({ pass: "review" });
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });

  test("a station's own question is answered in its own session, even after a validator halt and with a fixer", async () => {
    const host = hostWithRedTests();
    const { runners, calls } = fakeRunners({ fake: [pass(), halt("which db?"), pass()] });
    const m = validated({
      build: { validators: ["unit-checks"], onValidatorFail: "halt", next: { fail: "fix" } },
      fix: { onValidatorFail: "halt", next: { fail: "build" } },
    });
    await start(m, host, runners);
    await answer("fix the date", host, runners);
    await answer("Postgres", host, runners);
    assert.deepEqual([calls[2]?.kind, calls[2]?.sessionId, calls[2]?.prompt], ["resume", "fake-2", "Postgres"]);
  });
});

describe("a CI validator", () => {
  const judged = { validators: ["pipeline"] } as const;

  test("lets a station's pass stand when the module passes the checks", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    const end = await start(validated({ build: judged }), new FakeHost(), runners, {}, hub({ passed: true }));
    assert.equal(end.outcome, "pass");
  });

  test("judges only the stations that name a CI validator", async () => {
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const m = validated({ draft: { next: { pass: "build" } }, build: judged });
    const end = await start(m, new FakeHost(), runners, {}, hub(new NoBranchError("made-up cause")));
    assert.deepEqual([end.outcome, end.station, end.question?.includes("made-up cause")], ["halt", "build", true]);
  });

  test("stops for the user when there is no branch, whatever the fail transition", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    const m = withFixer({ ...judged, onValidatorFail: "fail" });
    const end = await start(m, new FakeHost(), runners, {}, hub(new NoBranchError("made-up cause")));
    assert.deepEqual([end.outcome, calls.length, end.question?.includes("made-up cause")], ["halt", 1, true]);
  });

  test("starts no run when a validator names a module the table lacks", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    await assert.rejects(start(validated({ build: judged }), new FakeHost(), runners, {}, {}), UnknownVersionControlError);
  });

  test("continues no halted run when the table has lost its module", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(validated({ build: judged }), host, runners);
    await assert.rejects(answer("postgres", host, runners, {}), UnknownVersionControlError);
  });
});

describe("a run with a command validator and a CI validator", () => {
  const both = { validators: ["unit-checks", "pipeline"] } as const;
  const REJECTED: Rejection = {
    passed: false,
    reason: "Failed pipelines: integration-suite",
    commands: ["hub logs 41", "hub logs 42"],
  };

  /** Fail `build` on red tests and a red pipeline, and give back both sessions' calls. */
  async function callsAfterFailure(next: StationDefinition["next"] = { fail: "fix" }): Promise<[Call, Call]> {
    const { runners, calls } = fakeRunners({ fake: [pass(), halt("which db?")] });
    await start(withFixer({ ...both, next }), hostWithRedTests(), runners, {}, hub(REJECTED));
    const [first, second] = calls;
    assert.ok(first && second, "expected the failures to reach a second session");
    return [first, second];
  }

  test("tells the first session about both before it works", async () => {
    const [{ prompt }] = await callsAfterFailure();
    assert.deepEqual([prompt.includes("npm test"), prompt.includes(HUB_REQUIREMENT)], [true, true]);
  });

  test("lets the first session run the up-front commands of both", async () => {
    const [{ commands }] = await callsAfterFailure();
    assert.deepEqual(commands, ["npm test", "hub status"]);
  });

  test("tells the next session why each one failed", async () => {
    const [, { prompt }] = await callsAfterFailure();
    assert.deepEqual([/\b17\b/.test(prompt), prompt.includes(REJECTED.reason)], [true, true]);
  });

  test("tells the next session every command that looks into the failures", async () => {
    const [, { prompt }] = await callsAfterFailure();
    const missing = ["npm test", ...REJECTED.commands].filter((command) => !prompt.includes(`\`${command}\``));
    assert.deepEqual(missing, []);
  });

  test("lets the next session run every command that looks into the failures", async () => {
    const [, { commands }] = await callsAfterFailure();
    assert.deepEqual(commands, ["npm test", ...REJECTED.commands]);
  });

  test("lets a session resumed after the failures run their commands and its own", async () => {
    const [, { kind, commands }] = await callsAfterFailure({ fail: RESUME });
    assert.deepEqual([kind, commands], ["resume", ["npm test", "hub status", ...REJECTED.commands]]);
  });

  test("lets a session resumed with the user's answer run the up-front commands of both", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await start(validated({ build: both }), host, runners);
    await answer("postgres", host, runners);
    assert.deepEqual(calls[1]?.commands, ["npm test", "hub status"]);
  });

  test("fails the station when the module finds no checks, never passes it", async () => {
    const noChecks: Rejection = { passed: false, reason: "There are no CI checks", commands: [] };
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await start(withFixer({ validators: ["pipeline"] }), new FakeHost(), runners, {}, hub(noChecks));
    assert.match(calls[1]?.prompt ?? "", /fix-skill/);
  });
});

describe("a made-up version control module under another name", () => {
  test("judges a run through the same contract", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    const { hub: forge } = hub({ passed: false, reason: "The forge is cold", commands: [] });
    const m = { ...withFixer({ validators: ["smelter"] }), validators: { smelter: { ci: "forge" } } };
    assert.ok(forge);
    await start(m, new FakeHost(), runners, {}, { ...hub(), forge });
    assert.match(calls[1]?.prompt ?? "", /smelter.*The forge is cold/);
  });
});

describe("the rules in a station's prompt", () => {
  test("holds every one of the harness's rules", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await start(machine({ build: {} }), new FakeHost(), runners);
    assert.deepEqual(HARNESS_RULES.filter((rule) => !calls[0]?.prompt.includes(rule)), []);
  });

  test("holds the user's own rules in order, after the harness's", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = { ...machine({ build: {} }), stationRules: ["Never amend an ADR.", "Write in British English."] };
    await start(m, new FakeHost(), runners);
    const prompt = calls[0]?.prompt ?? "";
    const found = [HARNESS_RULES.at(-1) ?? "", "Never amend an ADR.", "Write in British English."].map((rule) => prompt.indexOf(rule));
    assert.ok(!found.includes(-1) && found.every((at, n) => n === 0 || at > (found[n - 1] ?? 0)), `found at ${found}`);
  });
});

describe("the commands a session may run", () => {
  test("include the station's own validator commands in a new session", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await start(validated({ build: { validators: ["unit-checks", "style"] } }), new FakeHost(), runners);
    assert.deepEqual(calls[0]?.commands, ["npm test", "npm run lint"]);
  });
});

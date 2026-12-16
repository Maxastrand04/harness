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
import { HeadMovedError } from "../engine/errors/head-moved.ts";
import { MissingInputError } from "../engine/errors/missing-input.ts";
import { NoHaltedRunError } from "../engine/errors/no-halted-run.ts";
import { RunInProgressError } from "../engine/errors/run-in-progress.ts";
import { UnknownInputError } from "../engine/errors/unknown-input.ts";
import { UnknownRunnerError } from "../engine/errors/unknown-runner.ts";
import { UnknownStationError } from "../engine/errors/unknown-station.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

const BRANCH = "feature";

class FakeHost implements Host {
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

  startProcess(): HostProcess {
    throw new Error("the fake host starts no process");
  }

  async wait(): Promise<void> {}
}

interface Call {
  readonly runner: string;
  readonly kind: "run" | "resume";
  readonly prompt: string;
  readonly model: string;
  readonly allow: readonly string[];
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

function start(m: StateMachine, host: FakeHost, runners: RunnerTable, inputs: Record<string, string> = {}) {
  return startRun({ machine: m, branch: BRANCH, inputs, host, runners });
}

function answer(text: string, host: FakeHost, runners: RunnerTable) {
  return answerRun({ branch: BRANCH, answer: text, host, runners });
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
    const { runners } = fakeRunners({
      fake: [() => assert.rejects(answer("postgres", host, runners), NoHaltedRunError).then(pass)],
    });
    await start(machine({ plan: {} }), host, runners);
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
    const { runners } = fakeRunners({
      fake: [() => assert.rejects(start(machine({ plan: {} }), host, runners), RunInProgressError).then(pass)],
    });
    await start(machine({ plan: {} }), host, runners);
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

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../engine/config.ts";
import type { ConfigProblem, LoadResult } from "../engine/config.ts";
import { UnknownVersionControlError } from "../engine/errors/unknown-version-control.ts";
import type { StateMachine, StationDefinition } from "../engine/machine.ts";
import { answerRun, startRun } from "../engine/run.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import { runValidators } from "../engine/validator.ts";
import { MissingFileError } from "../host/host.ts";
import type { Host, HostProcess } from "../host/host.ts";
import type { RunnerTable, StationReport } from "../runner/runner.ts";
import { NoBranchError } from "../vc/errors/no-branch.ts";
import { CHECKS_APPEAR_LIMIT, CHECKS_FINISH_LIMIT, githubVersionControl } from "../vc/github/github.ts";
import type { CiRejection, CiVerdict, VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

const BRANCH = "feature";
const HEAD = "abc1234def5678abc1234def5678abc1234def56";
const OLD_HEAD = "0000000def5678abc1234def5678abc1234def56";
const GLOBAL_PATH = "/home/user/.config/harness/config.json";
const REPO = "/work/repo";
const REPO_PATH = "/work/repo/.harness/config.json";
/** Past every limit, so a wait that never gives up fails its test instead of hanging. */
const GIVE_UP_AFTER = 3 * 60 * 60_000;

/** A host that stores snapshots and files in memory. It starts no process, so engine code that reads CI itself fails. */
class FakeHost implements Host {
  readonly files = new Map<string, string>();
  readonly snapshots = new Map<string, RunSnapshot>();

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.branch, structuredClone(snapshot));
  }

  async loadSnapshot(branch: string): Promise<RunSnapshot | undefined> {
    return structuredClone(this.snapshots.get(branch));
  }

  async headCommit(): Promise<string> {
    return HEAD;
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

  startProcess(command: string, args: readonly string[]): HostProcess {
    throw new Error(`this fake host starts no process, not "${command} ${args.join(" ")}"`);
  }

  async wait(_milliseconds: number): Promise<void> {}
}

interface Check {
  readonly name: string;
  readonly state: "pass" | "fail" | "pending" | "skipping" | "cancel" | "neutral" | "expected";
  /** The GitHub Actions run the check belongs to. A check from another service has none. */
  readonly runId?: string;
}

/** What GitHub knows about a branch's PR. */
interface PullRequest {
  readonly head: string;
  readonly checks: readonly Check[];
}

/**
 * A project folder with `git` and `gh` in it, whose clock moves only when the
 * module waits. `git` answers the usual ways to ask for the branch and commit.
 */
class GitHubHost extends FakeHost {
  /** The branch checked out, or `undefined` for a detached HEAD. */
  branch: string | undefined = BRANCH;
  /** When set, every `git` call fails with this message and exit code. */
  gitFailure: { readonly message: string; readonly exitCode: number } | undefined;
  /** A branch's PR as GitHub reports it after this many milliseconds, or `undefined` when it has none. */
  github: (elapsed: number, branch: string) => PullRequest | undefined = () => undefined;
  /** When set, `gh pr view` fails with this message at that time. */
  transientError: ((elapsed: number) => string | undefined) | undefined;
  /** A line `gh` prints to stderr ahead of its JSON. */
  warning: string | undefined;
  elapsed = 0;

  /** The engine's own way to a commit. The module has to find it itself. */
  override async headCommit(): Promise<string> {
    throw new Error("a version control module finds the commit itself");
  }

  override async wait(milliseconds: number): Promise<void> {
    this.elapsed += milliseconds;
    if (this.elapsed > GIVE_UP_AFTER) throw new Error("waited past every limit");
  }

  override startProcess(command: string, args: readonly string[]): HostProcess {
    if (command === "git") return this.git(args);
    if (command === "gh" && args[0] === "pr" && args[1] === "view") return this.pullRequest(args.slice(2));
    throw new Error(`the fake host cannot run "${command} ${args.join(" ")}"`);
  }

  private git(args: readonly string[]): HostProcess {
    if (this.gitFailure !== undefined) return ended([this.gitFailure.message], this.gitFailure.exitCode);
    const line = args.join(" ");
    if (line === "branch --show-current") return ended(this.branch === undefined ? [] : [this.branch], 0);
    if (line === "rev-parse --abbrev-ref HEAD") return ended([this.branch ?? "HEAD"], 0);
    if (line === "rev-parse HEAD" || line === "rev-parse --verify HEAD") return ended([HEAD], 0);
    if (args[0] === "symbolic-ref" && args.at(-1) === "HEAD") {
      if (this.branch === undefined) return ended(["fatal: ref HEAD is not a symbolic ref"], 128);
      return ended([args.includes("--short") ? this.branch : `refs/heads/${this.branch}`], 0);
    }
    if (args[0] === "status" && args.includes("--porcelain=v2") && args.includes("--branch")) {
      return ended([`# branch.oid ${HEAD}`, `# branch.head ${this.branch ?? "(detached)"}`], 0);
    }
    throw new Error(`the fake git does not know "git ${line}"`);
  }

  private pullRequest(args: readonly string[]): HostProcess {
    const error = this.transientError?.(this.elapsed);
    if (error !== undefined) return ended([error], 1);
    const named = args[0]?.startsWith("-") === false ? args[0] : undefined;
    const branch = named ?? this.branch;
    const pr = branch === undefined ? undefined : this.github(this.elapsed, branch);
    if (pr === undefined) return ended([`no pull requests found for branch "${branch}"`], 1);
    const json = JSON.stringify({ headRefOid: pr.head, statusCheckRollup: pr.checks.map(rollup) });
    return ended(this.warning === undefined ? [json] : [this.warning, json], 0);
  }
}

function ended(lines: readonly string[], exit: number): HostProcess {
  return {
    output: (async function* () {
      yield* lines;
    })(),
    exited: Promise.resolve(exit),
    stop() {},
  };
}

/** One check in the two shapes `statusCheckRollup` mixes: a check run, or a status another service set. */
function rollup({ name, state, runId }: Check): Record<string, string> {
  const result = {
    pass: "SUCCESS",
    fail: "FAILURE",
    pending: "PENDING",
    skipping: "SKIPPED",
    cancel: "CANCELLED",
    neutral: "NEUTRAL",
    expected: "EXPECTED",
  }[state];
  if (runId === undefined) return { context: name, state: result };
  const pending = state === "pending";
  return {
    name,
    status: pending ? "IN_PROGRESS" : "COMPLETED",
    conclusion: pending ? "" : result,
    detailsUrl: `https://github.com/owner/repo/actions/runs/${runId}/job/9${runId}`,
  };
}

/** A made-up version control module that gives this verdict, or fails with this error. */
function moduleGiving(verdict: CiVerdict | Error): VersionControlTable[string] {
  return () => ({
    async judgeChecks(): Promise<CiVerdict> {
      if (verdict instanceof Error) throw verdict;
      return verdict;
    },
  });
}

const REJECTED: CiRejection = {
  passed: false,
  reason: "Failed checks: integration-suite",
  logCommands: ["hub logs 41", "hub logs 42"],
};

interface Request {
  readonly kind: "run" | "resume";
  readonly prompt: string;
  readonly commands: readonly string[];
}

/** A runner whose sessions end with each result in turn, recording what each was started with. */
function fakeRunner(...results: StationReport["result"][]): { runners: RunnerTable; requests: Request[] } {
  const requests: Request[] = [];
  const queue = [...results];
  const report = (sessionId: string): StationReport => {
    const result = queue.shift();
    if (result === undefined) throw new Error("the fake runner ran out of results");
    return { result, reason: "done", question: result === "halt" ? "Which one?" : undefined, sessionId, denied: [] };
  };
  const runners: RunnerTable = {
    fake: () => ({
      async run({ prompt, commands }) {
        requests.push({ kind: "run", prompt, commands });
        return report(`session-${requests.length}`);
      },
      async resume({ prompt, commands, sessionId }) {
        requests.push({ kind: "resume", prompt, commands });
        return report(sessionId);
      },
      async installed() {
        return true;
      },
    }),
  };
  return { runners, requests };
}

/** A machine that starts at its first station, with a CI validator `pipeline` on the made-up module `hub`. */
function machine(stations: Record<string, Partial<StationDefinition>>): StateMachine {
  return {
    name: "test-machine",
    start: Object.keys(stations)[0] ?? "",
    defaultVisitLimit: 5,
    inputs: {},
    validators: { pipeline: { ci: "hub" } },
    stations: Object.fromEntries(
      Object.entries(stations).map(([name, station]) => [
        name,
        { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...station },
      ]),
    ),
  };
}

const JUDGED: Partial<StationDefinition> = { validators: ["pipeline"] };

// ---------------------------------------------------------------------------
// The config
// ---------------------------------------------------------------------------

/** Load a one-station config, with these validators in the machine, a second machine and the repo config. */
function load(validators: {
  readonly machine?: Record<string, unknown>;
  readonly otherMachine?: Record<string, unknown>;
  readonly repo?: Record<string, unknown>;
  readonly used?: readonly string[];
}): Promise<LoadResult> {
  const host = new FakeHost();
  const entry = { start: "build", defaultVisitLimit: 2, stations: { build: {} } };
  const global = {
    runners: { fake: {} },
    stations: { build: { skill: "build-skill", runner: "fake", model: "m1", validators: validators.used ?? [] } },
    stateMachines: {
      main: { ...entry, validators: validators.machine ?? {} },
      other: { ...entry, validators: validators.otherMachine ?? {} },
    },
  };
  host.files.set(GLOBAL_PATH, JSON.stringify(global));
  if (validators.repo !== undefined) host.files.set(REPO_PATH, JSON.stringify({ validators: validators.repo }));
  const passes = moduleGiving({ passed: true });
  return loadConfig({
    machine: "main",
    repoRoot: REPO,
    host,
    runners: fakeRunner().runners,
    versionControls: { hub: passes, forge: passes },
  });
}

async function problemsOf(result: Promise<LoadResult>): Promise<readonly ConfigProblem[]> {
  const loaded = await result;
  assert.ok(!loaded.ok, "expected the config to be refused");
  return loaded.problems;
}

/** Where each problem is, without its wording. */
async function placesOf(result: Promise<LoadResult>): Promise<object[]> {
  return (await problemsOf(result)).map(({ kind, file, pointer }) => ({ kind, file, pointer }));
}

describe("a CI validator in the config", () => {
  test("names the version control module it uses", async () => {
    /** A CI validator that names a module the harness has loads with that name. */
    const result = await load({ machine: { pipeline: { ci: "hub" } }, used: ["pipeline"] });
    assert.deepEqual(result.ok && result.config.machine.validators["pipeline"], { ci: "hub" });
  });

  test("is refused when it names no module", async () => {
    /** The old spelling, `true`, is a problem at the value itself. */
    assert.deepEqual(await placesOf(load({ machine: { pipeline: { ci: true } } })), [
      { kind: "schema", file: GLOBAL_PATH, pointer: "/stateMachines/main/validators/pipeline/ci" },
    ]);
  });

  test("is refused when the name is empty", async () => {
    /** An empty module name is a problem that says the name is empty. */
    const [problem] = await problemsOf(load({ machine: { pipeline: { ci: "" } } }));
    assert.match(problem?.message ?? "", /empty/i);
  });

  test("is a config problem when it names a module the harness lacks", async () => {
    /** An unknown module name is reported at the value that holds it. */
    assert.deepEqual(await placesOf(load({ machine: { pipeline: { ci: "hubb" } }, used: ["pipeline"] })), [
      { kind: "unknown-version-control", file: GLOBAL_PATH, pointer: "/stateMachines/main/validators/pipeline/ci" },
    ]);
  });

  test("lists the modules the harness has when it names an unknown one", async () => {
    /** The problem's message holds every module name the user could have meant. */
    const [problem] = await problemsOf(load({ machine: { pipeline: { ci: "hubb" } } }));
    assert.match(problem?.message ?? "", /(?=.*\bhub\b)(?=.*\bforge\b)/s);
  });

  test("is checked when no station uses it", async () => {
    /** A typo in an unused validator is reported too. */
    const kinds = (await problemsOf(load({ machine: { spare: { ci: "hubb" } } }))).map(({ kind }) => kind);
    assert.deepEqual(kinds, ["unknown-version-control"]);
  });

  test("is checked in a state machine that is not the one to run", async () => {
    /** A typo anywhere in the global config is reported. */
    assert.deepEqual(await placesOf(load({ otherMachine: { pipeline: { ci: "hubb" } } })), [
      { kind: "unknown-version-control", file: GLOBAL_PATH, pointer: "/stateMachines/other/validators/pipeline/ci" },
    ]);
  });

  test("is reported in the repo config when the typo is there", async () => {
    /** The problem names the file the user has to fix. */
    assert.deepEqual(await placesOf(load({ repo: { pipeline: { ci: "hubb" } } })), [
      { kind: "unknown-version-control", file: REPO_PATH, pointer: "/validators/pipeline/ci" },
    ]);
  });

  test("is checked in both files before either is reported", async () => {
    /** One load reports the unknown names of both files. */
    const result = load({ machine: { pipeline: { ci: "hubb" } }, repo: { extra: { ci: "forgge" } } });
    const found = (await problemsOf(result)).map(({ kind, file }) => `${kind} in ${file}`);
    assert.deepEqual(found.sort(), [
      `unknown-version-control in ${GLOBAL_PATH}`,
      `unknown-version-control in ${REPO_PATH}`,
    ]);
  });

  test("does not mistake a name every object has for a module", async () => {
    /** `toString` is an unknown module, not one found on the table's prototype. */
    const kinds = (await problemsOf(load({ machine: { pipeline: { ci: "toString" } } }))).map(({ kind }) => kind);
    assert.deepEqual(kinds, ["unknown-version-control"]);
  });
});

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

describe("the engine with a CI validator", () => {
  test("lets a station's pass stand when the module passes the checks", async () => {
    /** A green verdict from the named module ends the run as a pass. */
    const end = await startRun({
      machine: machine({ build: JUDGED }),
      branch: BRANCH,
      inputs: {},
      host: new FakeHost(),
      runners: fakeRunner("pass").runners,
      versionControls: { hub: moduleGiving({ passed: true }) },
    });
    assert.equal(end.outcome, "pass");
  });

  test("asks the module the validator names", async () => {
    /** With several modules, only the named one's verdict counts. */
    const failures = await runValidators({
      machine: machine({ build: JUDGED }),
      station: "build",
      branch: BRANCH,
      host: new FakeHost(),
      versionControls: { forge: moduleGiving({ ...REJECTED, reason: "wrong module" }), hub: moduleGiving(REJECTED) },
    });
    assert.deepEqual(failures.map((failure) => failure.kind === "ci" && failure.reason), [REJECTED.reason]);
  });

  test("returns the module's reason and log commands under the validator's name", async () => {
    /** A CI failure holds what the module said and nothing about the service. */
    const failures = await runValidators({
      machine: machine({ build: JUDGED }),
      station: "build",
      branch: BRANCH,
      host: new FakeHost(),
      versionControls: { hub: moduleGiving(REJECTED) },
    });
    assert.deepEqual(failures, [
      { kind: "ci", validator: "pipeline", reason: REJECTED.reason, logCommands: REJECTED.logCommands },
    ]);
  });

  /** Run a machine whose first station fails CI, and return what the session that gets the failure was started with. */
  async function afterRejection(fail: string | undefined): Promise<Request> {
    const { runners, requests } = fakeRunner("pass", "halt");
    await startRun({
      machine: machine({ build: { ...JUDGED, next: fail === undefined ? {} : { fail } }, repair: {} }),
      branch: BRANCH,
      inputs: {},
      host: new FakeHost(),
      runners,
      versionControls: { hub: moduleGiving(REJECTED) },
    });
    const request = requests[1];
    assert.ok(request !== undefined, "expected a session to get the failure");
    return request;
  }

  test("carries the reason to the station the fail transition names", async () => {
    /** The next station's prompt holds the module's reason. */
    assert.ok((await afterRejection("repair")).prompt.includes(REJECTED.reason));
  });

  test("carries every log command to the station the fail transition names", async () => {
    /** The next station's prompt holds each command, exactly as the module wrote it. */
    const { prompt } = await afterRejection("repair");
    assert.deepEqual(REJECTED.logCommands.filter((command) => !prompt.includes(`\`${command}\``)), []);
  });

  test("lets the next station's session run the log commands", async () => {
    /** The runner is told to allow each command the module returned. */
    assert.deepEqual((await afterRejection("repair")).commands, REJECTED.logCommands);
  });

  test("lets a resumed session run the log commands", async () => {
    /** With no fail transition the same session continues, with the same commands allowed. */
    const { kind, commands } = await afterRejection(undefined);
    assert.deepEqual({ kind, commands }, { kind: "resume", commands: REJECTED.logCommands });
  });

  test("judges only the stations that name a CI validator", async () => {
    /** A station without one passes even where version control cannot work, and the run stops at the one that has it. */
    const { outcome, station, question } = await startRun({
      machine: machine({ draft: { next: { pass: "build" } }, build: JUDGED }),
      branch: BRANCH,
      inputs: {},
      host: new FakeHost(),
      runners: fakeRunner("pass", "pass").runners,
      versionControls: { hub: moduleGiving(new NoBranchError("made-up cause")) },
    });
    assert.deepEqual(
      { outcome, station, saysWhy: question?.includes("made-up cause") },
      { outcome: "halt", station: "build", saysWhy: true },
    );
  });

  test("stops for the user when there is no branch, whatever the fail transition", async () => {
    /** No session is told to repair a missing branch, and the user sees the cause. */
    const { runners, requests } = fakeRunner("pass", "pass");
    const end = await startRun({
      machine: machine({ build: { ...JUDGED, onValidatorFail: "fail", next: { fail: "repair" } }, repair: {} }),
      branch: BRANCH,
      inputs: {},
      host: new FakeHost(),
      runners,
      versionControls: { hub: moduleGiving(new NoBranchError("made-up cause")) },
    });
    assert.deepEqual(
      { outcome: end.outcome, sessions: requests.length, saysWhy: end.question?.includes("made-up cause") },
      { outcome: "halt", sessions: 1, saysWhy: true },
    );
  });

  test("passes on the module's error when there is no branch", async () => {
    /** `runValidators` throws NoBranchError, so no caller can take it for a failed check. */
    await assert.rejects(
      runValidators({
        machine: machine({ build: JUDGED }),
        station: "build",
        branch: BRANCH,
        host: new FakeHost(),
        versionControls: { hub: moduleGiving(new NoBranchError("made-up cause")) },
      }),
      NoBranchError,
    );
  });

  test("refuses to judge with a module the table lacks", async () => {
    /** `runValidators` throws UnknownVersionControlError for an unknown name. */
    await assert.rejects(
      runValidators({
        machine: machine({ build: JUDGED }),
        station: "build",
        branch: BRANCH,
        host: new FakeHost(),
        versionControls: {},
      }),
      UnknownVersionControlError,
    );
  });

  test("starts no run when a validator names a module the table lacks", async () => {
    /** `startRun` throws UnknownVersionControlError for an unknown name. */
    await assert.rejects(
      startRun({
        machine: machine({ build: JUDGED }),
        branch: BRANCH,
        inputs: {},
        host: new FakeHost(),
        runners: fakeRunner("pass").runners,
        versionControls: {},
      }),
      UnknownVersionControlError,
    );
  });

  test("continues no halted run when the table has lost its module", async () => {
    /** `answerRun` throws UnknownVersionControlError for an unknown name. */
    const host = new FakeHost();
    const { runners } = fakeRunner("halt", "pass");
    const versionControls = { hub: moduleGiving({ passed: true }) };
    await startRun({ machine: machine({ build: JUDGED }), branch: BRANCH, inputs: {}, host, runners, versionControls });
    await assert.rejects(
      answerRun({ branch: BRANCH, answer: "That one", host, runners, versionControls: {} }),
      UnknownVersionControlError,
    );
  });
});

// ---------------------------------------------------------------------------
// The GitHub module
// ---------------------------------------------------------------------------

const GREEN: Check = { name: "test", state: "pass", runId: "111" };
const RED: Check = { name: "test", state: "fail", runId: "111" };
const PENDING: Check = { name: "slow-suite", state: "pending", runId: "111" };

const judge = (host: Host): Promise<CiVerdict> => githubVersionControl(host).judgeChecks();

/** Whether the checks passed. */
async function passes(host: Host): Promise<boolean> {
  return (await judge(host)).passed;
}

async function rejection(host: Host): Promise<CiRejection> {
  const verdict = await judge(host);
  assert.ok(!verdict.passed, "expected the checks not to pass");
  return verdict;
}

function hostWithChecks(...checks: Check[]): GitHubHost {
  const host = new GitHubHost();
  host.github = () => ({ head: HEAD, checks });
  return host;
}

describe("the GitHub module", () => {
  test("passes when every check passed", async () => {
    /** All green checks on the head commit are a pass. */
    assert.equal(await passes(hostWithChecks(GREEN, { name: "types", state: "pass", runId: "222" })), true);
  });

  test("judges the branch the project folder is on", async () => {
    /** Another branch's red checks do not count. */
    const host = new GitHubHost();
    host.branch = "other-work";
    host.github = (_, branch) => ({ head: HEAD, checks: [branch === "other-work" ? GREEN : RED] });
    assert.equal(await passes(host), true);
  });

  test("counts a skipped check as passed", async () => {
    /** Skipped is a pass. */
    assert.equal(await passes(hostWithChecks(GREEN, { name: "deploy", state: "skipping", runId: "222" })), true);
  });

  test("counts a neutral check as passed", async () => {
    /** Neutral is a pass. */
    assert.equal(await passes(hostWithChecks(GREEN, { name: "advice", state: "neutral", runId: "222" })), true);
  });

  test("counts a cancelled check as failed", async () => {
    /** Cancelled is not a pass. */
    assert.equal(await passes(hostWithChecks(GREEN, { name: "types", state: "cancel", runId: "222" })), false);
  });

  test("waits for a running check and passes when it passes", async () => {
    /** A check still running is no verdict yet. */
    const host = new GitHubHost();
    host.github = (elapsed) => ({ head: HEAD, checks: [elapsed < 5 * 60_000 ? PENDING : GREEN] });
    assert.equal(await passes(host), true);
  });

  test("waits for a status another service still expects", async () => {
    /** An expected status is still to come, not failed. */
    const host = new GitHubHost();
    host.github = (elapsed) => ({
      head: HEAD,
      checks: [{ name: "preview-deploy", state: elapsed < 5 * 60_000 ? "expected" : "pass" }],
    });
    assert.equal(await passes(host), true);
  });

  test("passes when checks appear shortly after the push", async () => {
    /** No checks yet is not a verdict within the appear limit. */
    const host = new GitHubHost();
    host.github = (elapsed) => ({ head: HEAD, checks: elapsed < CHECKS_APPEAR_LIMIT / 2 ? [] : [GREEN] });
    assert.equal(await passes(host), true);
  });

  test("passes when GitHub catches up with the head commit within the limit", async () => {
    /** An old head on the PR gets time to move. */
    const host = new GitHubHost();
    host.github = (elapsed) => ({ head: elapsed < CHECKS_APPEAR_LIMIT / 2 ? OLD_HEAD : HEAD, checks: [GREEN] });
    assert.equal(await passes(host), true);
  });

  test("names the failed check in the reason", async () => {
    /** The reason says which check failed, also one from another service. */
    assert.match((await rejection(hostWithChecks(GREEN, { name: "preview-deploy", state: "fail" }))).reason, /preview-deploy/);
  });

  test("names the commit it judged in the reason", async () => {
    /** The reason says which commit the checks belong to. */
    assert.ok((await rejection(hostWithChecks(RED))).reason.includes(HEAD.slice(0, 7)));
  });

  test("returns the command that reads a failed check's log", async () => {
    /** The command is ready to run, with the failed run's id in it. */
    assert.deepEqual((await rejection(hostWithChecks(RED))).logCommands, ["gh run view 111 --log-failed"]);
  });

  test("returns a run's log command once when two of its checks failed", async () => {
    /** Two failed checks of one run share one log. */
    const { logCommands } = await rejection(hostWithChecks(RED, { name: "types", state: "fail", runId: "111" }));
    assert.deepEqual(logCommands, ["gh run view 111 --log-failed"]);
  });

  test("returns no log command for a failed check from another service", async () => {
    /** GitHub holds no log for a status another service set. */
    assert.deepEqual((await rejection(hostWithChecks({ name: "preview-deploy", state: "fail" }))).logCommands, []);
  });

  test("waits for every check to finish, so it returns every failed log", async () => {
    /** A first failure does not end the wait. */
    const host = new GitHubHost();
    host.github = (elapsed) => ({
      head: HEAD,
      checks: [RED, { name: "types", state: elapsed < 5 * 60_000 ? "pending" : "fail", runId: "222" }],
    });
    assert.deepEqual([...(await rejection(host)).logCommands].sort(), [
      "gh run view 111 --log-failed",
      "gh run view 222 --log-failed",
    ]);
  });

  test("keeps a failed check's log command when another check never finishes", async () => {
    /** Giving up on one check does not lose the failure of another. */
    const host = hostWithChecks(RED, { name: "types", state: "pending", runId: "222" });
    assert.deepEqual((await rejection(host)).logCommands, ["gh run view 111 --log-failed"]);
  });

  test("says the commit may not be pushed when the PR is at another commit", async () => {
    /** An older commit's green checks do not count, and the reason points at the push. */
    const host = new GitHubHost();
    host.github = () => ({ head: OLD_HEAD, checks: [GREEN] });
    assert.match((await rejection(host)).reason, /push/i);
  });

  test("says there is no PR when the branch has none", async () => {
    /** A branch with no PR fails with that as the reason. */
    assert.match((await rejection(new GitHubHost())).reason, /\bno\b.*\b(PR|pull request)/i);
  });

  test("says there are no checks when none ever appear", async () => {
    /** A commit no check ever runs on fails with that as the reason. */
    assert.match((await rejection(hostWithChecks())).reason, /\bno\b.*\bchecks?\b/i);
  });

  test("names the check that never finished", async () => {
    /** The reason says which check was still running at the limit. */
    assert.match((await rejection(hostWithChecks(PENDING))).reason, /(?=.*slow-suite)(?=.*(running|finish))/is);
  });

  test("returns no log command when no check failed", async () => {
    /** A check that never finished has no failed log. */
    assert.deepEqual((await rejection(hostWithChecks(PENDING))).logCommands, []);
  });

  test("gives checks the whole appear limit and little more", async () => {
    /** The wait for a first check is the same minute as before the move. */
    const host = hostWithChecks();
    await judge(host);
    assert.ok(host.elapsed >= CHECKS_APPEAR_LIMIT && host.elapsed <= 2 * CHECKS_APPEAR_LIMIT, `waited ${host.elapsed} ms`);
  });

  test("gives running checks the whole finish limit and little more", async () => {
    /** The wait for running checks is the same half hour as before the move. */
    const host = hostWithChecks(PENDING);
    await judge(host);
    const most = CHECKS_FINISH_LIMIT + 2 * CHECKS_APPEAR_LIMIT;
    assert.ok(host.elapsed >= CHECKS_FINISH_LIMIT && host.elapsed <= most, `waited ${host.elapsed} ms`);
  });

  test("reads the checks past a warning with braces", async () => {
    /** What `gh` prints to stderr does not hide its answer. */
    const host = hostWithChecks(GREEN);
    host.warning = "warning: ignoring {legacy} config";
    assert.equal(await passes(host), true);
  });

  test("survives scattered gh errors during a long wait", async () => {
    /** Errors that pass do not add up to a failure. */
    const host = new GitHubHost();
    const blips = new Set([60_000, 120_000, 180_000, 240_000, 300_000, 360_000, 420_000]);
    host.transientError = (elapsed) => (blips.has(elapsed) ? "HTTP 502: Bad Gateway" : undefined);
    host.github = (elapsed) => ({ head: HEAD, checks: [elapsed < 500_000 ? PENDING : GREEN] });
    assert.equal(await passes(host), true);
  });

  test("throws NoBranchError on a detached HEAD", async () => {
    /** A commit on no branch is for the user to look into, not a failed check. */
    const host = hostWithChecks(GREEN);
    host.branch = undefined;
    await assert.rejects(judge(host), NoBranchError);
  });

  test("throws NoBranchError in a folder that is not a git repo", async () => {
    /** A folder git cannot read has no branch to judge. */
    const host = hostWithChecks(GREEN);
    host.gitFailure = { message: "fatal: not a git repository (or any of the parent directories): .git", exitCode: 128 };
    await assert.rejects(judge(host), NoBranchError);
  });

  test("throws NoBranchError when git is not installed", async () => {
    /** Without git the module cannot find a branch to judge. */
    const host = hostWithChecks(GREEN);
    host.gitFailure = { message: "git: command not found", exitCode: 127 };
    await assert.rejects(judge(host), NoBranchError);
  });
});

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import type { Rejection, Verdict } from "../engine/handler.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { NoBranchError } from "../vc/errors/no-branch.ts";
import { CHECKS_APPEAR_LIMIT, githubVersionControl } from "../vc/github/github.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

const BRANCH = "feature";
const HEAD = "abc1234def5678abc1234def5678abc1234def56";
const OLD_HEAD = "0000000def5678abc1234def5678abc1234def56";
/** Past every limit, so a wait that never gives up fails its test instead of hanging. */
const GIVE_UP_AFTER = 3 * 60 * 60_000;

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
class FakeHost implements Host {
  /** The branch checked out, or `undefined` for a detached HEAD. */
  branch: string | undefined = BRANCH;
  /** When set, every `git` call fails with this message and exit code. */
  gitFailure: { readonly message: string; readonly exitCode: number } | undefined;
  /** A line `git` prints to stderr after its answer. */
  gitWarning: string | undefined;
  /** A branch's PR as GitHub reports it after this many milliseconds, or `undefined` when it has none. */
  github: (elapsed: number, branch: string) => PullRequest | undefined = () => undefined;
  /** When set, `gh pr view` fails with this message at that time. */
  transientError: ((elapsed: number) => string | undefined) | undefined;
  /** A line `gh` prints to stderr ahead of its JSON. */
  warning: string | undefined;
  /** When set, what `gh pr view` prints in place of the PR. */
  printed: string | undefined;
  elapsed = 0;

  async wait(milliseconds: number): Promise<void> {
    this.elapsed += milliseconds;
    if (this.elapsed > GIVE_UP_AFTER) throw new Error("waited past every limit");
  }

  async now(): Promise<number> {
    return this.elapsed;
  }

  startProcess(command: string, args: readonly string[]): HostProcess {
    if (command === "git") return this.git(args);
    if (command === "gh" && args[0] === "pr" && args[1] === "view") return this.pullRequest(args.slice(2));
    throw new Error(`the fake host cannot run "${command} ${args.join(" ")}"`);
  }

  async saveSnapshot(): Promise<void> {}

  async loadSnapshot(): Promise<RunSnapshot | undefined> {
    return undefined;
  }

  async thisOwner(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async ownerPresence(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async becomeOwner(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return undefined;
  }

  async sendProgress(): Promise<void> {}

  async readTextFile(): Promise<string> {
    throw new Error("the fake host holds no files");
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async folderExists(): Promise<boolean> {
    return true;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }

  private git(args: readonly string[]): HostProcess {
    if (this.gitFailure !== undefined) return ended([this.gitFailure.message], this.gitFailure.exitCode);
    const { lines, exitCode } = this.gitAnswer(args);
    return ended(this.gitWarning === undefined ? lines : [...lines, this.gitWarning], exitCode);
  }

  private gitAnswer(args: readonly string[]): { readonly lines: readonly string[]; readonly exitCode: number } {
    const line = args.join(" ");
    if (line === "branch --show-current") return { lines: this.branch === undefined ? [] : [this.branch], exitCode: 0 };
    if (line === "rev-parse --abbrev-ref HEAD") return { lines: [this.branch ?? "HEAD"], exitCode: 0 };
    if (line === "rev-parse HEAD" || line === "rev-parse --verify HEAD") return { lines: [HEAD], exitCode: 0 };
    if (args[0] === "symbolic-ref" && args.at(-1) === "HEAD") {
      if (this.branch === undefined) return { lines: ["fatal: ref HEAD is not a symbolic ref"], exitCode: 128 };
      return { lines: [args.includes("--short") ? this.branch : `refs/heads/${this.branch}`], exitCode: 0 };
    }
    if (args[0] === "status" && args.includes("--porcelain=v2") && args.includes("--branch")) {
      return { lines: [`# branch.oid ${HEAD}`, `# branch.head ${this.branch ?? "(detached)"}`], exitCode: 0 };
    }
    throw new Error(`the fake git does not know "git ${line}"`);
  }

  private pullRequest(args: readonly string[]): HostProcess {
    const error = this.transientError?.(this.elapsed);
    if (error !== undefined) return ended([error], 1);
    if (this.printed !== undefined) return ended([this.printed], 0);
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

const GREEN: Check = { name: "test", state: "pass", runId: "111" };
const RED: Check = { name: "test", state: "fail", runId: "111" };
const PENDING: Check = { name: "slow-suite", state: "pending", runId: "111" };

function judge(host: Host): Promise<Verdict> {
  return githubVersionControl(host).judge();
}

/** Whether the checks passed. */
async function passes(host: Host): Promise<boolean> {
  return (await judge(host)).passed;
}

async function rejection(host: Host): Promise<Rejection> {
  const verdict = await judge(host);
  assert.ok(!verdict.passed, "expected the checks not to pass");
  return verdict;
}

function hostWithChecks(...checks: Check[]): FakeHost {
  const host = new FakeHost();
  host.github = () => ({ head: HEAD, checks });
  return host;
}

/** A host that starts no process, so a handler that does more than describe itself fails. */
function hostThatRunsNothing(): FakeHost {
  const host = new FakeHost();
  host.startProcess = (command) => {
    throw new Error(`nothing may run before the work is judged, not "${command}"`);
  };
  return host;
}

describe("what the GitHub module gives a session up front", () => {
  test("says up front that commits must be pushed", () => {
    assert.match(githubVersionControl(hostThatRunsNothing()).requirement, /\bCI\b.*\bpush\b/);
  });

  test("gives the session no command to run up front", () => {
    assert.deepEqual(githubVersionControl(hostThatRunsNothing()).commands, []);
  });
});

describe("the GitHub module's verdict", () => {
  test("passes when every check passed", async () => {
    assert.equal(await passes(hostWithChecks(GREEN, { name: "types", state: "pass", runId: "222" })), true);
  });

  test("judges the branch the project folder is on", async () => {
    const host = new FakeHost();
    host.branch = "other-work";
    host.github = (_, branch) => ({ head: HEAD, checks: [branch === "other-work" ? GREEN : RED] });
    assert.equal(await passes(host), true);
  });

  test("counts a skipped check as passed", async () => {
    assert.equal(await passes(hostWithChecks(GREEN, { name: "deploy", state: "skipping", runId: "222" })), true);
  });

  test("counts a neutral check as passed", async () => {
    assert.equal(await passes(hostWithChecks(GREEN, { name: "advice", state: "neutral", runId: "222" })), true);
  });

  test("counts a cancelled check as failed", async () => {
    assert.equal(await passes(hostWithChecks(GREEN, { name: "types", state: "cancel", runId: "222" })), false);
  });

  test("reads the checks past a warning with braces", async () => {
    const host = hostWithChecks(GREEN);
    host.warning = "warning: ignoring {legacy} config";
    assert.equal(await passes(host), true);
  });

  test("reads the branch and commit past a warning git prints after them", async () => {
    const host = hostWithChecks(GREEN);
    host.gitWarning = "warning: unable to access '/home/user/.config/git/attributes'";
    assert.equal(await passes(host), true);
  });
});

describe("the GitHub module's wait", () => {
  test("waits for a running check and passes when it passes", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({ head: HEAD, checks: [elapsed < 5 * 60_000 ? PENDING : GREEN] });
    assert.equal(await passes(host), true);
  });

  test("waits for a status another service still expects", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({
      head: HEAD,
      checks: [{ name: "preview-deploy", state: elapsed < 5 * 60_000 ? "expected" : "pass" }],
    });
    assert.equal(await passes(host), true);
  });

  test("passes when checks appear shortly after the push", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({ head: HEAD, checks: elapsed < CHECKS_APPEAR_LIMIT / 2 ? [] : [GREEN] });
    assert.equal(await passes(host), true);
  });

  test("passes when GitHub catches up with the head commit within the limit", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({ head: elapsed < CHECKS_APPEAR_LIMIT / 2 ? OLD_HEAD : HEAD, checks: [GREEN] });
    assert.equal(await passes(host), true);
  });

  test("gives checks the whole appear limit and little more", async () => {
    const host = hostWithChecks();
    await judge(host);
    assert.ok(host.elapsed >= 60_000 && host.elapsed <= 2 * 60_000, `waited ${host.elapsed} ms`);
  });

  test("gives running checks the whole finish limit and little more", async () => {
    const host = hostWithChecks(PENDING);
    await judge(host);
    assert.ok(host.elapsed >= 30 * 60_000 && host.elapsed <= 32 * 60_000, `waited ${host.elapsed} ms`);
  });

  test("survives scattered gh errors during a long wait", async () => {
    const host = new FakeHost();
    const blips = new Set([60_000, 120_000, 180_000, 240_000, 300_000, 360_000, 420_000]);
    host.transientError = (elapsed) => (blips.has(elapsed) ? "HTTP 502: Bad Gateway" : undefined);
    host.github = (elapsed) => ({ head: HEAD, checks: [elapsed < 500_000 ? PENDING : GREEN] });
    assert.equal(await passes(host), true);
  });
});

describe("the GitHub module's reason", () => {
  test("names the failed check in the reason", async () => {
    const host = hostWithChecks(GREEN, { name: "preview-deploy", state: "fail" });
    assert.match((await rejection(host)).reason, /preview-deploy/);
  });

  test("names the commit it judged in the reason", async () => {
    assert.ok((await rejection(hostWithChecks(RED))).reason.includes(HEAD.slice(0, 7)));
  });

  test("says the commit may not be pushed when the PR is at another commit", async () => {
    const host = new FakeHost();
    host.github = () => ({ head: OLD_HEAD, checks: [GREEN] });
    assert.match((await rejection(host)).reason, /push/i);
  });

  test("says there is no PR when the branch has none", async () => {
    assert.match((await rejection(new FakeHost())).reason, /\bno\b.*\b(PR|pull request)/i);
  });

  test("says there are no checks when none ever appear", async () => {
    assert.match((await rejection(hostWithChecks())).reason, /\bno\b.*\bchecks?\b/i);
  });

  test("says there are no checks when GitHub gives null for them", async () => {
    const host = new FakeHost();
    host.printed = JSON.stringify({ headRefOid: HEAD, statusCheckRollup: null });
    assert.match((await rejection(host)).reason, /\bno\b.*\bchecks?\b/i);
  });

  test("says gh printed no JSON when its answer holds none", async () => {
    const host = new FakeHost();
    host.printed = "A new release of gh is available";
    assert.match((await rejection(host)).reason, /no JSON/);
  });

  test("names the check that never finished", async () => {
    assert.match((await rejection(hostWithChecks(PENDING))).reason, /(?=.*slow-suite)(?=.*(running|finish))/is);
  });
});

describe("the GitHub module's log commands", () => {
  test("returns the command that reads a failed check's log", async () => {
    assert.deepEqual((await rejection(hostWithChecks(RED))).commands, ["gh run view 111 --log-failed"]);
  });

  test("returns the command that reads a cancelled check's log", async () => {
    const host = hostWithChecks(GREEN, { name: "types", state: "cancel", runId: "222" });
    assert.deepEqual((await rejection(host)).commands, ["gh run view 222 --log-failed"]);
  });

  test("returns a run's log command once when two of its checks failed", async () => {
    const host = hostWithChecks(RED, { name: "types", state: "fail", runId: "111" });
    assert.deepEqual((await rejection(host)).commands, ["gh run view 111 --log-failed"]);
  });

  test("returns no log command for a failed check from another service", async () => {
    assert.deepEqual((await rejection(hostWithChecks({ name: "preview-deploy", state: "fail" }))).commands, []);
  });

  test("waits for every check to finish, so it returns every failed log", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({
      head: HEAD,
      checks: [RED, { name: "types", state: elapsed < 5 * 60_000 ? "pending" : "fail", runId: "222" }],
    });
    assert.deepEqual([...(await rejection(host)).commands].sort(), [
      "gh run view 111 --log-failed",
      "gh run view 222 --log-failed",
    ]);
  });

  test("keeps a failed check's log command when another check never finishes", async () => {
    const host = hostWithChecks(RED, { name: "types", state: "pending", runId: "222" });
    assert.deepEqual((await rejection(host)).commands, ["gh run view 111 --log-failed"]);
  });

  test("returns no log command when no check failed", async () => {
    assert.deepEqual((await rejection(hostWithChecks(PENDING))).commands, []);
  });

  test("returns no log command when no check ever appears", async () => {
    assert.deepEqual((await rejection(hostWithChecks())).commands, []);
  });
});

describe("the GitHub module with no branch to judge", () => {
  test("throws NoBranchError on a detached HEAD", async () => {
    const host = hostWithChecks(GREEN);
    host.branch = undefined;
    await assert.rejects(judge(host), NoBranchError);
  });

  test("throws NoBranchError in a folder that is not a git repo", async () => {
    const host = hostWithChecks(GREEN);
    host.gitFailure = { message: "fatal: not a git repository (or any of the parent directories): .git", exitCode: 128 };
    await assert.rejects(judge(host), NoBranchError);
  });

  test("throws NoBranchError when git is not installed", async () => {
    const host = hostWithChecks(GREEN);
    host.gitFailure = { message: "git: command not found", exitCode: 127 };
    await assert.rejects(judge(host), NoBranchError);
  });
});

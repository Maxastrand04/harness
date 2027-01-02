import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { RunInProgressError } from "../../engine/errors/run-in-progress.ts";
import { ConfigProblemsError } from "../../host/errors/config-problems.ts";
import { Runs } from "../../host/runs.ts";
import { NoRepoError } from "../../vc/errors/no-repo.ts";
import { bench } from "./bench.mts";
import type { Bench } from "./bench.mts";

// ---------------------------------------------------------------------------
// Whole runs on real git. `claude` is a shell script, so no test starts a real
// agent (PCR-0003).
// ---------------------------------------------------------------------------

/** What the stand-in for `claude` does: note where it runs, leave a file behind, and print the scripted report. */
const CLAUDE = `#!/bin/sh
if [ "$1" = --version ]; then echo "2.1.0 (Claude Code)"; exit 0; fi
pwd -P >> "$HOME/sessions"
echo made > station-output
cat "$HOME/reply"
`;

const REPO_CONFIG = join(".harness", "config.json");

/** A repo config with worktrees on and a validator that leaves a mark in the user's home. */
const repoConfig = (mark: string): string =>
  JSON.stringify({ worktrees: true, validators: { check: { command: `touch "$HOME/${mark}"` } } });

function printed(report: { result: string; reason: string; question: string | null }): string {
  return `${JSON.stringify({ type: "system", subtype: "init", cwd: "/", session_id: "s1" })}\n${JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    api_error_status: null,
    session_id: "s1",
    structured_output: report,
    permission_denials: [],
  })}\n`;
}

class RunBench {
  readonly it: Bench;
  readonly runs: Runs;

  constructor(it: Bench) {
    this.it = it;
    this.runs = new Runs(it.host, it.project, async () => {});
  }

  async replies(result: "pass" | "halt"): Promise<void> {
    const question = result === "halt" ? "Which database?" : null;
    await this.it.write(join(this.it.home, "reply"), printed({ result, reason: "scripted", question }));
  }

  start(branch = "login", inputs: Record<string, string> = {}): Promise<string> {
    return this.runs.start({ machine: "quick", branch, inputs });
  }

  startToStop(): Promise<void> {
    return this.it.host.untilStopped(() => this.start());
  }

  /** The folder each agent session ran in, in order. */
  async sessions(): Promise<string[]> {
    return (await readFile(join(this.it.home, "sessions"), "utf8")).trim().split("\n");
  }
}

/** A project with worktrees on and a branch `login`, whose own repo config is the one given. */
async function runBench(t: TestContext, onBranch = repoConfig("from-branch")): Promise<RunBench> {
  const it = await bench(t);
  await it.branchWith("login", REPO_CONFIG, onBranch);
  await it.write(join(it.project, REPO_CONFIG), repoConfig("from-project"));
  await it.write(join(it.home, "bin", "claude"), CLAUDE);
  await chmod(join(it.home, "bin", "claude"), 0o755);
  await it.write(
    join(it.home, ".config", "harness", "config.json"),
    JSON.stringify({
      runners: { claude: {} },
      stations: { build: { skill: "build-it", runner: "claude", model: "m1", validators: ["check"] } },
      stateMachines: {
        quick: {
          start: "build",
          defaultVisitLimit: 3,
          validators: { check: { command: "true" } },
          inputs: { ticket: { required: false } },
          stations: { build: {} },
        },
      },
    }),
  );
  const ready = new RunBench(it);
  await ready.replies("pass");
  return ready;
}

describe("a run started on a branch", { concurrency: true }, () => {
  test("runs its agent in the branch's worktree", async (t) => {
    /** The station works on the branch its start named. */
    const b = await runBench(t);
    await b.startToStop();
    assert.deepEqual(await b.sessions(), [b.it.worktree("login")]);
  });

  test("runs the validators of the worktree's repo config", async (t) => {
    /** The branch may check its work in its own way. */
    const b = await runBench(t);
    await b.startToStop();
    assert.equal(existsSync(join(b.it.home, "from-branch")), true);
  });

  test("leaves the project folder untouched", async (t) => {
    /** What the station writes stays out of the user's way. */
    const b = await runBench(t);
    await b.startToStop();
    assert.equal(existsSync(join(b.it.project, "station-output")), false);
  });

  test("keeps its worktree once it has ended", async (t) => {
    /** The user can look at the work and push it. */
    const b = await runBench(t);
    await b.startToStop();
    assert.equal(existsSync(join(b.it.worktree("login"), "station-output")), true);
  });

  test("is stored with its worktree's folder and name", async (t) => {
    /** A later session finds the run where it works. */
    const b = await runBench(t);
    await b.startToStop();
    assert.deepEqual(b.it.host.stored?.folder, { path: b.it.worktree("login"), worktree: "login" });
  });

  test("works in a finished run's worktree with that run's files", async (t) => {
    /** A second run carries on from what the first one left. */
    const b = await runBench(t);
    await b.startToStop();
    const draft = join(b.it.worktree("login"), "draft.txt");
    await b.it.write(draft, "unfinished");
    await b.startToStop();
    assert.deepEqual(
      [await b.sessions(), await readFile(draft, "utf8")],
      [[b.it.worktree("login"), b.it.worktree("login")], "unfinished"],
    );
  });
});

describe("a halted run in a worktree", { concurrency: true }, () => {
  async function halted(t: TestContext): Promise<{ b: RunBench; id: string }> {
    const b = await runBench(t);
    await b.replies("halt");
    await b.startToStop();
    await b.replies("pass");
    return { b, id: b.it.host.stored?.id ?? "" };
  }

  test("stays in its worktree when the setting is turned off", async (t) => {
    /** A changed setting moves no run that has started. */
    const { b, id } = await halted(t);
    await b.it.write(join(b.it.project, REPO_CONFIG), JSON.stringify({ worktrees: false }));
    await b.it.host.untilStopped(() => b.runs.answer(id, "postgres"));
    assert.deepEqual(await b.sessions(), [b.it.worktree("login"), b.it.worktree("login")]);
  });

  test("takes an answer while the project folder's repo config is broken", async (t) => {
    /** The run reads the repo config of the folder it works in. */
    const { b, id } = await halted(t);
    await b.it.write(join(b.it.project, REPO_CONFIG), "{");
    await b.it.host.untilStopped(() => b.runs.answer(id, "postgres"));
    assert.equal(b.it.host.stored?.outcome, "pass");
  });
});

/** Matches a start refused over one config file. */
const refusedOver = (file: string) => (error: unknown) =>
  error instanceof ConfigProblemsError && error.problems.every((problem) => problem.file === file);

describe("a refused start on a branch", { concurrency: true }, () => {
  test("gives the problems of the worktree's repo config", async (t) => {
    /** The branch's own config is the one that is checked. */
    const b = await runBench(t, "{");
    await assert.rejects(b.start(), refusedOver(join(b.it.worktree("login"), REPO_CONFIG)));
  });

  test("leaves no new worktree behind", async (t) => {
    /** The worktree had to be made to find the problem, and goes away again. */
    const b = await runBench(t, "{");
    await assert.rejects(b.start(), refusedOver(join(b.it.worktree("login"), REPO_CONFIG)));
    assert.equal(existsSync(b.it.worktree("login")), false);
  });

  test("leaves the worktree of an unfinished run alone", async (t) => {
    /** The refused start did not make that worktree. */
    const b = await runBench(t);
    await b.replies("halt");
    await b.startToStop();
    await assert.rejects(b.start(), RunInProgressError);
    assert.equal(existsSync(join(b.it.worktree("login"), "station-output")), true);
  });

  test("leaves the worktree it made when another start's run works there", async (t) => {
    /** Another session can find the new worktree and start its run first. */
    const b = await runBench(t);
    await b.replies("halt");
    const { host, project } = b.it;
    const other = new Runs(host, project, async () => {});
    const thisOwner = host.thisOwner.bind(host);
    host.thisOwner = async () => {
      host.thisOwner = thisOwner;
      await host.untilStopped(() => other.start({ machine: "quick", branch: "login", inputs: {} }));
      return thisOwner();
    };
    await assert.rejects(b.start(), RunInProgressError);
    assert.equal(existsSync(join(b.it.worktree("login"), "station-output")), true);
  });

  test("says when the project folder has no git", async (t) => {
    /** With worktrees on, no run can start there. */
    const b = await runBench(t);
    await rm(join(b.it.project, ".git"), { recursive: true });
    await assert.rejects(b.start(), NoRepoError);
  });
});

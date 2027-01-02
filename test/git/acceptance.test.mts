import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { RunInProgressError } from "../../engine/errors/run-in-progress.ts";
import type { RunOwner, RunSnapshot } from "../../engine/snapshot.ts";
import { ConfigProblemsError } from "../../host/errors/config-problems.ts";
import { MissingFileError } from "../../host/errors/missing-file.ts";
import type { Host, HostProcess, OwnerPresence, ProcessEnvironment } from "../../host/host.ts";
import { Runs } from "../../host/runs.ts";
import { BranchInUseError } from "../../vc/errors/branch-in-use.ts";
import { NoRepoError } from "../../vc/errors/no-repo.ts";
import { UnknownBranchError } from "../../vc/errors/unknown-branch.ts";
import { WorktreeFailedError } from "../../vc/errors/worktree-failed.ts";
import { openWorktree } from "../../vc/table.ts";
import { NodeHost } from "../runners/node-host.mts";

// ---------------------------------------------------------------------------
// Real git on throwaway repos. `claude` is a shell script, so no test starts a
// real agent (PCR-0003), and no process sees the user's own git settings.
// ---------------------------------------------------------------------------

const run = promisify(execFile);

/** What the stand-in for `claude` does: note where it runs, leave a file behind, and print the scripted report. */
const CLAUDE = `#!/bin/sh
if [ "$1" = --version ]; then echo "2.1.0 (Claude Code)"; exit 0; fi
pwd -P >> "$HOME/sessions"
echo made > station-output
cat "$HOME/reply"
`;

/** A host on real files and processes that keeps its one run in memory. */
class GitHost implements Host {
  readonly #node: NodeHost;
  stored: RunSnapshot | undefined;
  #stopped = (): void => {};

  constructor(node: NodeHost) {
    this.#node = node;
  }

  startProcess(command: string, args: readonly string[], environment?: ProcessEnvironment, folder?: string): HostProcess {
    return this.#node.startProcess(command, args, environment, folder);
  }

  folderExists(path: string): Promise<boolean> {
    return this.#node.folderExists(path);
  }

  homeFolder(): Promise<string> {
    return this.#node.homeFolder();
  }

  async readTextFile(path: string): Promise<string> {
    if (!existsSync(path)) throw new MissingFileError(path);
    return readFile(path, "utf8");
  }

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.stored = structuredClone(snapshot);
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return this.stored?.id === id ? structuredClone(this.stored) : undefined;
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return this.stored?.status === "ended" ? undefined : structuredClone(this.stored);
  }

  async thisOwner(): Promise<RunOwner> {
    return { processId: 1, startedAt: "Fri Jan  1 10:00:00 2027" };
  }

  async ownerPresence(): Promise<OwnerPresence> {
    return "exists";
  }

  async becomeOwner(snapshot: RunSnapshot): Promise<boolean> {
    await this.saveSnapshot(snapshot);
    return true;
  }

  async sendProgress({ status }: RunSnapshot): Promise<void> {
    if (status !== "running") this.#stopped();
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }

  /** Do something that sets the run going, and wait until the run stops again. */
  async untilStopped(act: () => Promise<unknown>): Promise<void> {
    const stopped = new Promise<void>((resolve) => {
      this.#stopped = resolve;
    });
    await act();
    await stopped;
  }
}

/** A user's home and a project repo called `shop` on branch `main`, with one commit. */
class Bench {
  readonly root: string;
  readonly home: string;
  readonly project: string;
  readonly host: GitHost;
  readonly node: NodeHost;
  readonly environment: Record<string, string>;

  constructor(root: string) {
    this.root = root;
    this.home = join(root, "home");
    this.project = join(root, "work", "shop");
    this.environment = {
      PATH: `${join(this.home, "bin")}:${process.env["PATH"] ?? ""}`,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    this.node = new NodeHost(this.project, this.home, this.environment);
    this.host = new GitHost(this.node);
  }

  /** Where the harness keeps the worktree of a branch. */
  worktree(branch: string): string {
    return join(this.home, ".harness", "worktrees", "shop", branch);
  }

  open(branch: string) {
    return openWorktree(this.host, this.project, branch);
  }

  async git(folder: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, { cwd: folder, env: { ...this.environment, HOME: this.home } });
    return stdout.trim();
  }

  async write(path: string, text: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }

  /** Commit a file on a new branch, and go back to `main`. */
  async branchWith(branch: string, file: string, text: string): Promise<void> {
    await this.git(this.project, "checkout", "-q", "-b", branch);
    await this.write(join(this.project, file), text);
    await this.git(this.project, "add", file);
    await this.git(this.project, "commit", "-q", "-m", `add ${file}`);
    await this.git(this.project, "checkout", "-q", "main");
  }

  /** Give the project a remote, and push these branches to it. */
  async push(...branches: string[]): Promise<void> {
    const remote = join(this.root, "remote.git");
    await this.git(this.root, "init", "-q", "--bare", remote);
    await this.git(this.project, "remote", "add", "origin", remote);
    await this.git(this.project, "push", "-q", "origin", ...branches);
  }
}

async function bench(t: TestContext): Promise<Bench> {
  const it = new Bench(await realpath(await mkdtemp(join(tmpdir(), "harness-git-"))));
  t.after(async () => {
    it.node.stopAll();
    await rm(it.root, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(it.home, { recursive: true });
  await mkdir(it.project, { recursive: true });
  await it.git(it.project, "init", "-q", "-b", "main");
  await it.git(it.project, "commit", "-q", "--allow-empty", "-m", "start");
  return it;
}

describe("opening a worktree for a local branch", { concurrency: true }, () => {
  test("puts it under the harness's own folder, by repo and branch", async (t) => {
    /** The user can find every worktree in one place. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    assert.equal((await it.open("login")).folder, it.worktree("login"));
  });

  test("checks the branch out in it", async (t) => {
    /** A run's commits land on the branch its start named. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    const { folder } = await it.open("login");
    assert.equal(await it.git(folder, "symbolic-ref", "--short", "HEAD"), "login");
  });

  test("names it after the branch", async (t) => {
    /** The pane shows a name the user typed. */
    const it = await bench(t);
    await it.git(it.project, "branch", "feature/login");
    assert.equal((await it.open("feature/login")).name, "feature/login");
  });

  test("works for a branch with a slash in its name", async (t) => {
    /** Such names are common, and a slash is also a folder separator. */
    const it = await bench(t);
    await it.branchWith("feature/login", "login.txt", "hello");
    const { folder } = await it.open("feature/login");
    assert.equal(await readFile(join(folder, "login.txt"), "utf8"), "hello");
  });

  test("leaves the project folder on its own branch", async (t) => {
    /** The user goes on working there. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    await it.open("login");
    assert.equal(await it.git(it.project, "symbolic-ref", "--short", "HEAD"), "main");
  });

  test("keeps the branch where it stands when its remote is ahead", async (t) => {
    /** The user may have a reason to stay behind (ADR-0040). */
    const it = await bench(t);
    await it.branchWith("login", "new.txt", "pushed");
    await it.push("login");
    await it.git(it.project, "branch", "-q", "-f", "login", "main");
    const { folder } = await it.open("login");
    assert.equal(await it.git(folder, "rev-parse", "HEAD"), await it.git(it.project, "rev-parse", "main"));
  });

  test("makes it again after the user deleted its folder by hand", async (t) => {
    /** Git still lists a deleted worktree, which must not block the branch for good. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    const { folder } = await it.open("login");
    await rm(folder, { recursive: true });
    await it.open("login");
    assert.equal(await it.git(folder, "symbolic-ref", "--short", "HEAD"), "login");
  });
});

describe("opening a worktree for a branch that is only on the remote", { concurrency: true }, () => {
  /** A project that has never fetched the branch `login`, which its remote has. */
  async function unfetched(t: TestContext): Promise<{ it: Bench; commit: string }> {
    const it = await bench(t);
    await it.branchWith("login", "login.txt", "hello");
    const commit = await it.git(it.project, "rev-parse", "login");
    await it.push("main", "login");
    await it.git(it.project, "branch", "-q", "-D", "login");
    await it.git(it.project, "update-ref", "-d", "refs/remotes/origin/login");
    return { it, commit };
  }

  test("fetches the branch", async (t) => {
    /** A branch a script or a teammate pushed can be run on at once. */
    const { it, commit } = await unfetched(t);
    const { folder } = await it.open("login");
    assert.equal(await it.git(folder, "rev-parse", "HEAD"), commit);
  });

  test("checks out a local branch of the same name", async (t) => {
    /** A detached commit would lose the run's work and have no CI checks. */
    const { it } = await unfetched(t);
    const { folder } = await it.open("login");
    assert.equal(await it.git(folder, "symbolic-ref", "--short", "HEAD"), "login");
  });
});

describe("opening a worktree that exists already", { concurrency: true }, () => {
  async function reopened(t: TestContext) {
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    const first = await it.open("login");
    await it.write(join(first.folder, "draft.txt"), "unfinished");
    return { first, second: await it.open("login") };
  }

  test("gives the same folder", async (t) => {
    /** A new run on the branch takes over where the finished one stopped. */
    const { first, second } = await reopened(t);
    assert.equal(second.folder, first.folder);
  });

  test("leaves its uncommitted files as they are", async (t) => {
    /** Nothing a finished run left behind is lost. */
    const { second } = await reopened(t);
    assert.equal(await readFile(join(second.folder, "draft.txt"), "utf8"), "unfinished");
  });
});

describe("refusing a worktree", { concurrency: true }, () => {
  test("for a branch that exists nowhere", async (t) => {
    /** A typo does not start a run on a new branch. */
    const it = await bench(t);
    await it.push("main");
    await assert.rejects(
      it.open("lgoin"),
      (error) => error instanceof UnknownBranchError && error.branch === "lgoin",
    );
  });

  test("for an unknown branch in a repo without a remote", async (t) => {
    /** Having nowhere to fetch from is no failure of its own. */
    const it = await bench(t);
    await assert.rejects(it.open("login"), UnknownBranchError);
  });

  test("for a name that is a tag and no branch", async (t) => {
    /** Git would check a tag out without a branch. */
    const it = await bench(t);
    await it.git(it.project, "tag", "v1");
    await assert.rejects(it.open("v1"), UnknownBranchError);
  });

  test("for a name that reads like a git option", async (t) => {
    /** What the user typed is only ever a branch. */
    const it = await bench(t);
    await assert.rejects(it.open("--detach"), UnknownBranchError);
  });

  test("for the branch the project folder is on, naming that folder", async (t) => {
    /** The user learns where the branch is in use. */
    const it = await bench(t);
    await assert.rejects(
      it.open("main"),
      (error) => error instanceof BranchInUseError && error.folder === it.project,
    );
  });

  test("for a branch in a worktree the user made, naming that folder", async (t) => {
    /** The harness works only in folders it made. */
    const it = await bench(t);
    const own = join(it.root, "my-login");
    await it.git(it.project, "worktree", "add", "-q", "-b", "login", own);
    await assert.rejects(
      it.open("login"),
      (error) => error instanceof BranchInUseError && error.folder === own,
    );
  });

  test("in a folder without git", async (t) => {
    /** Worktrees need a repo to be made from. */
    const it = await bench(t);
    await rm(join(it.project, ".git"), { recursive: true });
    await assert.rejects(
      it.open("main"),
      (error) => error instanceof NoRepoError && error.folder === it.project,
    );
  });

  /** A bench where another repo's files stand where the worktree should go. */
  async function occupied(t: TestContext): Promise<{ it: Bench; file: string }> {
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    const file = join(it.worktree("login"), "other.txt");
    await it.write(file, "another shop's work");
    return { it, file };
  }

  test("when git cannot make it", async (t) => {
    /** Two repos with the same name share a path, and the second one is refused. */
    const { it } = await occupied(t);
    await assert.rejects(
      it.open("login"),
      (error) => error instanceof WorktreeFailedError && error.printed.includes(it.worktree("login")),
    );
  });

  test("without touching what is in its place", async (t) => {
    /** Cleaning up after a failure never removes files the start did not make. */
    const { it, file } = await occupied(t);
    await assert.rejects(it.open("login"), WorktreeFailedError);
    assert.equal(await readFile(file, "utf8"), "another shop's work");
  });

  test("without leaving a new one behind when a checkout hook fails", async (t) => {
    /** Git keeps the folder it made when the repo's own hook then refuses. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    const hook = join(it.project, ".git", "hooks", "post-checkout");
    await it.write(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    await assert.rejects(it.open("login"), WorktreeFailedError);
    assert.equal(existsSync(it.worktree("login")), false);
  });
});

describe("undoing an opened worktree", { concurrency: true }, () => {
  test("removes one that was made for it", async (t) => {
    /** A refused start leaves no folder behind. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    const { folder, undo } = await it.open("login");
    await undo();
    assert.equal(existsSync(folder), false);
  });

  test("keeps the branch", async (t) => {
    /** Only the folder is taken back. */
    const it = await bench(t);
    await it.branchWith("login", "login.txt", "hello");
    const before = await it.git(it.project, "rev-parse", "login");
    await (await it.open("login")).undo();
    assert.equal(await it.git(it.project, "rev-parse", "login"), before);
  });

  test("frees the branch", async (t) => {
    /** The user can check it out elsewhere at once. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    await (await it.open("login")).undo();
    await it.git(it.project, "checkout", "-q", "login");
    assert.equal(await it.git(it.project, "symbolic-ref", "--short", "HEAD"), "login");
  });

  test("leaves one that existed before", async (t) => {
    /** A finished run's work survives a refused start on its worktree. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    const { folder } = await it.open("login");
    await (await it.open("login")).undo();
    assert.equal(existsSync(folder), true);
  });
});

// ---------------------------------------------------------------------------
// Whole runs, from a start that names a branch
// ---------------------------------------------------------------------------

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

  test("says when the project folder has no git", async (t) => {
    /** With worktrees on, no run can start there. */
    const b = await runBench(t);
    await rm(join(b.it.project, ".git"), { recursive: true });
    await assert.rejects(b.start(), NoRepoError);
  });
});

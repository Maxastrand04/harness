import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import type { Host, HostProcess } from "../../host/host.ts";
import { BranchInUseError } from "../../vc/errors/branch-in-use.ts";
import { NoRepoError } from "../../vc/errors/no-repo.ts";
import { UnknownBranchError } from "../../vc/errors/unknown-branch.ts";
import { WorktreeFailedError } from "../../vc/errors/worktree-failed.ts";
import { openWorktree } from "../../vc/table.ts";
import { bench } from "./bench.mts";
import type { Bench } from "./bench.mts";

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
    await it.remote("origin", "login");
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
  /** A project that has never fetched the branch `login`, which its remote of this name has. */
  async function unfetched(t: TestContext, remote = "origin"): Promise<{ it: Bench; commit: string }> {
    const it = await bench(t);
    await it.branchWith("login", "login.txt", "hello");
    const commit = await it.git(it.project, "rev-parse", "login");
    await it.remote(remote, "main", "login");
    await it.forget("login", remote);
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

  test("fetches it from a remote that is not called origin", async (t) => {
    /** A repo may call its remote anything. */
    const { it, commit } = await unfetched(t, "fork");
    const { folder } = await it.open("login");
    assert.equal(await it.git(folder, "rev-parse", "HEAD"), commit);
  });

  test("takes origin's branch when an earlier listed remote has one too", async (t) => {
    /** `origin` is the remote the user means. */
    const { it, commit } = await unfetched(t);
    await it.branchWith("login", "other.txt", "elsewhere");
    await it.remote("another", "login");
    await it.forget("login", "another");
    const { folder } = await it.open("login");
    assert.equal(await it.git(folder, "rev-parse", "HEAD"), commit);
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
    await it.remote("origin", "main");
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

  test("when the remote can't be reached", async (t) => {
    /** A branch that may exist is not reported as unknown. */
    const it = await bench(t);
    await it.git(it.project, "remote", "add", "origin", join(it.root, "nowhere.git"));
    await assert.rejects(it.open("login"), WorktreeFailedError);
  });

  test("when git is not installed, saying so", async () => {
    /** The user learns what to install, not that the folder has no repo. */
    const host = {
      startProcess: () => ({ output: (async function* () {})(), exited: Promise.resolve(127), stop() {} }),
    } as unknown as Host;
    await assert.rejects(
      openWorktree(host, "/work/shop", "login"),
      (error) => error instanceof WorktreeFailedError && error.printed.includes("git is not installed"),
    );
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

  test("without removing one that another start made first", async (t) => {
    /** Two sessions can start on one branch at the same moment, and the winner's run works there. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    const late = beforeAdding(it, () => it.open("login"));
    await assert.rejects(openWorktree(late, it.project, "login"), WorktreeFailedError);
    assert.equal(existsSync(it.worktree("login")), true);
  });

  test("while another start is still making it", async (t) => {
    /** Its files may be missing, and it goes away again if that start fails. */
    const it = await bench(t);
    await it.git(it.project, "branch", "login");
    const hook = join(it.project, ".git", "hooks", "post-checkout");
    await it.write(hook, '#!/bin/sh\ntouch "$HOME/making"\nwhile [ ! -e "$HOME/go" ]; do sleep 0.02; done\n');
    await chmod(hook, 0o755);
    const first = it.open("login");
    while (!existsSync(join(it.home, "making"))) await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await it.open("login").catch((error: unknown) => error);
    await it.write(join(it.home, "go"), "");
    await first;
    assert.ok(second instanceof WorktreeFailedError);
  });
});

/** The bench's host, but something else happens right before git is asked to add a worktree. */
function beforeAdding(it: Bench, happen: () => Promise<unknown>): Host {
  return {
    homeFolder: () => it.host.homeFolder(),
    folderExists: (path: string) => it.host.folderExists(path),
    startProcess: (command, args, environment, folder) => {
      const start = (): HostProcess => it.host.startProcess(command, args, environment, folder);
      if (args[0] !== "worktree" || args[1] !== "add") return start();
      const started = happen().then(start);
      return {
        output: (async function* () {
          yield* (await started).output;
        })(),
        exited: started.then(({ exited }) => exited),
        stop() {},
      };
    },
  } as Pick<Host, "homeFolder" | "folderExists" | "startProcess"> as Host;
}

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

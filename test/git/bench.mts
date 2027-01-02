import type { TestContext } from "node:test";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import type { RunOwner, RunSnapshot } from "../../engine/snapshot.ts";
import { MissingFileError } from "../../host/errors/missing-file.ts";
import type { Host, HostProcess, OwnerPresence, ProcessEnvironment } from "../../host/host.ts";
import { openWorktree } from "../../vc/table.ts";
import { NodeHost } from "../runners/node-host.mts";

// ---------------------------------------------------------------------------
// Real git on throwaway repos. No process sees the user's own git settings.
// ---------------------------------------------------------------------------

const run = promisify(execFile);

/** A host on real files and processes that keeps its one run in memory. */
export class GitHost implements Host {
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
export class Bench {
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

  /** Give the project a remote of this name, and push these branches to it. */
  async remote(name: string, ...branches: string[]): Promise<void> {
    const remote = join(this.root, `${name}.git`);
    await this.git(this.root, "init", "-q", "--bare", remote);
    await this.git(this.project, "remote", "add", name, remote);
    await this.git(this.project, "push", "-q", name, ...branches);
  }

  /** Take a pushed branch away here, so that only the remotes have it. */
  async forget(branch: string, ...remotes: string[]): Promise<void> {
    await this.git(this.project, "branch", "-q", "-D", branch);
    for (const name of remotes) await this.git(this.project, "update-ref", "-d", `refs/remotes/${name}/${branch}`);
  }
}

/** A fresh bench that is removed when the test ends. */
export async function bench(t: TestContext): Promise<Bench> {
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

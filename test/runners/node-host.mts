import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";

import type { Host, HostProcess, ProcessEnvironment } from "../../host/host.ts";
import { COULD_NOT_START, NO_SUCH_COMMAND, STOPPED } from "../../host/process.ts";

/**
 * A host that starts real processes through Node, for the runner suite. It
 * gives a process only the environment it was built with, so nothing from the
 * user's own setup reaches the runner's CLI (ADR-0028).
 */
export class NodeHost implements Host {
  /** Every line printed by the process started last. */
  printed: readonly string[] = [];
  readonly #project: string;
  readonly #home: string;
  readonly #environment: ProcessEnvironment;
  readonly #running = new Set<ChildProcess>();

  /**
   * Build a host for one test.
   *
   * @param project The absolute path of the folder processes run in.
   * @param home The absolute path of the folder that stands in for the user's home.
   * @param environment The whole environment of every process, apart from `HOME`.
   */
  constructor(project: string, home: string, environment: ProcessEnvironment) {
    this.#project = project;
    this.#home = home;
    this.#environment = environment;
  }

  /** Start a process. Its output comes once it has ended, stdout before stderr. */
  startProcess(command: string, args: readonly string[], environment: ProcessEnvironment = {}, folder = this.#project): HostProcess {
    const child = spawn(command, [...args], {
      cwd: folder,
      env: { ...this.#environment, HOME: this.#home, ...environment },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#running.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
    const exited = new Promise<number>((resolve) => {
      child.on("error", (error: NodeJS.ErrnoException) => {
        resolve(error.code === "ENOENT" ? NO_SUCH_COMMAND : COULD_NOT_START);
      });
      child.on("close", (code) => resolve(code ?? STOPPED));
    }).finally(() => this.#running.delete(child));
    const lines = exited.then(() => {
      this.printed = [stdout, stderr].flatMap((text) => (text === "" ? [] : text.replace(/\n$/, "").split("\n")));
      return this.printed;
    });
    return {
      output: (async function* () {
        yield* await lines;
      })(),
      exited,
      stop: () => void child.kill(),
    };
  }

  /** Stop every process still running, so one that hangs can't outlive its test. */
  stopAll(): void {
    for (const child of this.#running) child.kill("SIGKILL");
  }

  async folderExists(path: string): Promise<boolean> {
    return (await stat(path).catch(() => undefined))?.isDirectory() ?? false;
  }

  async homeFolder(): Promise<string> {
    return this.#home;
  }

  async thisOwner(): Promise<never> {
    return unused("thisOwner");
  }

  async ownerPresence(): Promise<never> {
    return unused("ownerPresence");
  }

  async becomeOwner(): Promise<never> {
    return unused("becomeOwner");
  }

  async saveSnapshot(): Promise<never> {
    return unused("saveSnapshot");
  }

  async loadSnapshot(): Promise<never> {
    return unused("loadSnapshot");
  }

  async loadUnfinished(): Promise<never> {
    return unused("loadUnfinished");
  }

  async sendProgress(): Promise<never> {
    return unused("sendProgress");
  }

  async readTextFile(): Promise<never> {
    return unused("readTextFile");
  }

  async environmentVariable(): Promise<never> {
    return unused("environmentVariable");
  }

  async wait(): Promise<never> {
    return unused("wait");
  }

  async now(): Promise<never> {
    return unused("now");
  }
}

function unused(method: string): never {
  throw new Error(`The runner suite's host has no ${method}`);
}

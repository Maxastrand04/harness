import type { Host, HostProcess, ProcessEnvironment } from "./host.ts";

/** The exit code of a command that exists but could not be run, such as one without permission. */
export const COULD_NOT_START = 126;
/** The exit code of a command that does not exist. */
export const NO_SUCH_COMMAND = 127;
/** The exit code of a process ended by SIGTERM, which one stopped before it started reports too. */
export const STOPPED = 143;

/** What a process printed and how it ended. */
export interface FinishedProcess {
  /** Everything it wrote to stdout and stderr, its lines joined by newlines. */
  readonly text: string;
  /** What it exited with. */
  readonly exitCode: number;
}

/**
 * Wait for a process to end and collect what it printed. Call it when the whole
 * output is needed at once, not line by line as it arrives.
 *
 * @param process The running process, its output not yet read.
 * @returns The process's output and exit code.
 */
export async function finish(process: HostProcess): Promise<FinishedProcess> {
  const lines: string[] = [];
  for await (const line of process.output) lines.push(line);
  return { text: lines.join("\n"), exitCode: await process.exited };
}

/**
 * Run a shell command from a config file in the run's folder and wait for it to
 * end. Call it for a command the user wrote, such as a validator's.
 *
 * @param command The shell command, passed to the shell unchanged.
 * @param host The host that runs it.
 * @param environment Changes to the environment it starts with. Defaults to none.
 * @returns The command's output and exit code.
 */
export function runShell(command: string, host: Host, environment?: ProcessEnvironment): Promise<FinishedProcess> {
  return finish(host.startProcess("sh", ["-c", command], environment));
}

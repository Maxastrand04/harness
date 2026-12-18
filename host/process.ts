import type { HostProcess } from "./host.ts";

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

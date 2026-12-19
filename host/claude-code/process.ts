import type { EngineInterface } from "claude-code";
import { messageOf } from "../../engine/message.ts";
import type { HostProcess, ProcessEnvironment } from "../host.ts";
import { COULD_NOT_START, NO_SUCH_COMMAND, STOPPED } from "../process.ts";

/**
 * Start a process for the engine through the mod's process API. The host calls
 * it for every process. The command starts once its output is first read.
 *
 * @param $ The session's mod interface.
 * @param folder The absolute path of the folder the process runs in.
 * @param command The program to run.
 * @param args Its arguments, passed as given with no shell.
 * @param environment Environment variables laid over the session's own, keyed by name. One set to `undefined` is left unset.
 * @returns The process.
 */
export function startProcess(
  $: EngineInterface,
  folder: string,
  command: string,
  args: readonly string[],
  environment: ProcessEnvironment = {},
): HostProcess {
  const env = variablesToSet(environment);
  const argv = [...unsetting(environment), command, ...args];
  let child: ReturnType<EngineInterface["process"]["spawn"]> | undefined;
  let stopped = false;
  let reportExit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    reportExit = resolve;
  });

  async function* readLines(): AsyncGenerator<string> {
    if (stopped) return reportExit(STOPPED);
    let exitCode: number;
    const unfinished = { stdout: "", stderr: "" };
    let problem: string | undefined;
    try {
      child = $.process.spawn({ argv, cwd: folder, env });
      let step = await child.next();
      while (!step.done) {
        const { stream, text } = step.value;
        const lines = (unfinished[stream] + text).split("\n");
        unfinished[stream] = lines.pop() ?? "";
        yield* lines.map(withoutCarriageReturn);
        step = await child.next();
      }
      exitCode = step.value?.code ?? STOPPED;
    } catch (error) {
      const reason = messageOf(error);
      if (stopped) exitCode = STOPPED;
      else if (reason.includes("ENOENT")) exitCode = NO_SUCH_COMMAND;
      else {
        exitCode = COULD_NOT_START;
        problem = reason;
      }
    }
    for (const line of [unfinished.stdout, unfinished.stderr]) {
      if (line !== "") yield withoutCarriageReturn(line);
    }
    if (problem !== undefined) yield* problem.split("\n");
    reportExit(exitCode);
  }

  return {
    output: readLines(),
    exited,
    stop() {
      stopped = true;
      void child?.return(undefined as never);
    },
  };
}

function variablesToSet(environment: ProcessEnvironment): Record<string, string> {
  const set = Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return Object.fromEntries(set);
}

/** The `env` command that unsets variables for the command after it, since the mod's process API can only set them. */
function unsetting(environment: ProcessEnvironment): string[] {
  const unset = Object.keys(environment).filter((name) => environment[name] === undefined);
  return unset.length === 0 ? [] : ["env", ...unset.flatMap((name) => ["-u", name]), "--"];
}

function withoutCarriageReturn(line: string): string {
  return line.replace(/\r$/, "");
}

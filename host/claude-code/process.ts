import type { EngineInterface } from "claude-code";
import { messageOf } from "../../engine/message.ts";
import type { HostProcess, ProcessEnvironment } from "../host.ts";
import { COULD_NOT_START, NO_SUCH_COMMAND, STOPPED } from "../process.ts";
import { isNotFound } from "./not-found.ts";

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
  const env = { ...variablesToSet(environment), HARNESS_CHILD: "1" };
  const argv = [...unsetting(environment), command, ...args];
  let child: ReturnType<EngineInterface["process"]["spawn"]> | undefined;
  let stopped = false;
  let reportExit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    reportExit = resolve;
  });

  async function* readLines(): AsyncGenerator<string> {
    if (stopped) return reportExit(STOPPED);
    const unfinished = { stdout: "", stderr: "" };
    let ending: Ending;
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
      ending = { exitCode: step.value?.code ?? STOPPED, problem: [] };
    } catch (error) {
      ending = stopped ? { exitCode: STOPPED, problem: [] } : endingAfter(error);
    }
    for (const line of [unfinished.stdout, unfinished.stderr]) {
      if (line !== "") yield withoutCarriageReturn(line);
    }
    yield* ending.problem;
    reportExit(ending.exitCode);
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

/** How a process ended, and the lines that say why when it could not start. */
interface Ending {
  readonly exitCode: number;
  readonly problem: readonly string[];
}

function endingAfter(error: unknown): Ending {
  if (isNotFound(error)) return { exitCode: NO_SUCH_COMMAND, problem: [] };
  return { exitCode: COULD_NOT_START, problem: messageOf(error).split("\n") };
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

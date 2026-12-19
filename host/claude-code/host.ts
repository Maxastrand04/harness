import type { EngineInterface } from "claude-code";
import { messageOf } from "../../engine/message.ts";
import type { RunSnapshot } from "../../engine/snapshot.ts";
import { MissingFileError } from "../host.ts";
import type { Host, HostProcess, ProcessEnvironment } from "../host.ts";
import { runMessage } from "./message.ts";

const NO_SUCH_COMMAND = 127;
const STOPPED_EXIT_CODE = 143;

/** Store key for the latest run in a project folder. */
export function folderRunKey(projectFolder: string): string {
  return `folder:${projectFolder}`;
}

/**
 * Build the engine's host on a Claude Code session. Call it once, when the
 * session starts. It keeps the run in the `harness` `run` session state and in
 * the mod's store, under the project folder. Progress that shows a run halted
 * or ended also sends the main agent a message, once the chat is idle.
 *
 * @param $ The session's mod interface.
 * @param projectFolder The absolute path of the folder the session started in.
 * @returns The host for that folder.
 */
export function claudeCodeHost($: EngineInterface, projectFolder: string): Host {
  const key = folderRunKey(projectFolder);

  return {
    async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
      await $.store.set(key, snapshot);
    },

    async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
      const stored = (await $.store.get(key)) as RunSnapshot | undefined;
      return stored?.id === id ? stored : undefined;
    },

    async loadUnfinished(): Promise<RunSnapshot | undefined> {
      const stored = (await $.store.get(key)) as RunSnapshot | undefined;
      return stored !== undefined && stored.status !== "ended" ? stored : undefined;
    },

    async sendProgress(snapshot: RunSnapshot): Promise<void> {
      await $.state.set({ plugin: "harness", key: "run" }, snapshot);
      if (snapshot.status === "halted" || snapshot.status === "ended") {
        void $.clock.sleep(0).then(() => $.prompt.submit({ text: runMessage(snapshot) })).catch(() => {});
      }
    },

    async readTextFile(path: string): Promise<string> {
      try {
        return await $.fs.read(path);
      } catch (error) {
        if (messageOf(error).includes("ENOENT")) throw new MissingFileError(path);
        throw error;
      }
    },

    async environmentVariable(name: string): Promise<string | undefined> {
      if (name === "HARNESS_CONFIG") return $.env.get("HARNESS_CONFIG");
      if (name === "HOME") return $.env.get("HOME");
      return undefined;
    },

    async homeFolder(): Promise<string> {
      const home = await $.env.get("HOME");
      if (home === undefined || home === "") throw new Error("HOME environment variable is not set");
      return home;
    },

    startProcess(command: string, args: readonly string[], environment?: ProcessEnvironment): HostProcess {
      return spawnProcess($, projectFolder, command, args, environment);
    },

    async wait(milliseconds: number): Promise<void> {
      await $.clock.sleep(milliseconds);
    },
  };
}

function spawnProcess(
  $: EngineInterface,
  cwd: string,
  command: string,
  args: readonly string[],
  environment?: ProcessEnvironment,
): HostProcess {
  const unset: string[] = [];
  const env: Record<string, string> = {};
  if (environment !== undefined) {
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) unset.push(name);
      else env[name] = value;
    }
  }
  const argv =
    unset.length > 0 ? ["env", ...unset.flatMap((name) => ["-u", name]), "--", command, ...args] : [command, ...args];

  const controller = new AbortController();
  let stopped = false;
  let stream: ReturnType<typeof $.process.spawn> | undefined;
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const output: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      let buffer = "";
      try {
        stream = $.process.spawn({ argv, cwd, env }, { signal: controller.signal });
        if (stopped) {
          void stream.return?.(undefined as never);
          resolveExit(STOPPED_EXIT_CODE);
          return;
        }
        for (;;) {
          const step = await stream.next();
          if (step.done) {
            if (buffer.length > 0) yield buffer.replace(/\r$/, "");
            const code = step.value?.code;
            resolveExit(code === null || code === undefined ? STOPPED_EXIT_CODE : code);
            return;
          }
          buffer += step.value.text;
          const parts = buffer.split("\n");
          buffer = parts.pop() ?? "";
          for (const line of parts) yield line.replace(/\r$/, "");
        }
      } catch (error) {
        if (buffer.length > 0) yield buffer.replace(/\r$/, "");
        if (messageOf(error).includes("ENOENT")) {
          resolveExit(NO_SUCH_COMMAND);
          return;
        }
        resolveExit(STOPPED_EXIT_CODE);
      }
    },
  };

  return {
    output,
    exited,
    stop() {
      stopped = true;
      controller.abort();
      void stream?.return?.(undefined as never);
    },
  };
}

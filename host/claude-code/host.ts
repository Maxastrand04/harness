import type { EngineInterface } from "claude-code";
import { messageOf } from "../../engine/message.ts";
import type { RunSnapshot } from "../../engine/snapshot.ts";
import { MissingFileError } from "../host.ts";
import type { Host } from "../host.ts";
import { runMessage, tellMainAgent } from "./message.ts";
import { startProcess } from "./process.ts";
import { showRun } from "./state.ts";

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
  return {
    async saveSnapshot(snapshot) {
      await $.store.set(storeKey(projectFolder), snapshot);
    },

    async loadSnapshot(id) {
      const stored = await storedRun($, projectFolder);
      return stored?.id === id ? stored : undefined;
    },

    async loadUnfinished() {
      const stored = await storedRun($, projectFolder);
      return stored?.status === "ended" ? undefined : stored;
    },

    async sendProgress(snapshot) {
      await showRun($, snapshot);
      if (snapshot.status === "running") return;
      void tellMainAgent($, runMessage(snapshot)).catch(() => {});
    },

    async readTextFile(path) {
      try {
        return await $.fs.read(path);
      } catch (error) {
        if (messageOf(error).includes("ENOENT")) throw new MissingFileError(path);
        throw error;
      }
    },

    async environmentVariable(name) {
      if (name === "HARNESS_CONFIG") return $.env.get("HARNESS_CONFIG");
      if (name === "HOME") return $.env.get("HOME");
      return undefined;
    },

    async homeFolder() {
      const home = await $.env.get("HOME");
      if (home === undefined || home === "") throw new Error("HOME environment variable is not set");
      return home;
    },

    startProcess: (command, args, environment) => startProcess($, projectFolder, command, args, environment),

    async wait(milliseconds) {
      await $.clock.sleep(milliseconds);
    },
  };
}

/**
 * Put the run the mod's store holds for a project folder back into session
 * state. Call it when a session starts, which begins without one.
 *
 * @param $ The session's mod interface.
 * @param projectFolder The absolute path of the folder the session started in.
 * @returns Resolves once session state holds the run, or at once when the folder has had none.
 */
export async function restoreRun($: EngineInterface, projectFolder: string): Promise<void> {
  const stored = await storedRun($, projectFolder);
  if (stored !== undefined) await showRun($, stored);
}

async function storedRun($: EngineInterface, projectFolder: string): Promise<RunSnapshot | undefined> {
  return (await $.store.get(storeKey(projectFolder))) as RunSnapshot | undefined;
}

function storeKey(projectFolder: string): string {
  return `folder:${projectFolder}`;
}

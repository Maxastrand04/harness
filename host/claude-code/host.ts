import type { EngineInterface } from "claude-code";
import { sameOwner } from "../../engine/owner.ts";
import type { RunOwner, RunSnapshot } from "../../engine/snapshot.ts";
import { MissingFileError } from "../errors/missing-file.ts";
import type { Host } from "../host.ts";
import { runMessage, tellMainAgent } from "./message.ts";
import { isNotFound } from "./not-found.ts";
import { findPresence, findThisOwner } from "./owner.ts";
import { startProcess } from "./process.ts";
import { showRun } from "./state.ts";

/**
 * Build the engine's host on a Claude Code session. Call it once, when the
 * session starts. It keeps the run in session state and in the mod's store. A
 * run that halts, pauses or ends also sends the main agent a message, once the
 * chat is idle.
 *
 * @param $ The session's mod interface.
 * @param projectFolder The absolute path of the folder the session started in.
 * @returns The host for that folder.
 */
export function claudeCodeHost($: EngineInterface, projectFolder: string): Host {
  let thisOwner: RunOwner | undefined;
  return {
    async saveSnapshot(snapshot) {
      await $.store.set(storeKey(projectFolder), snapshot);
    },

    async loadSnapshot(id) {
      const stored = await storedRun($, projectFolder);
      return stored?.id === id ? stored : undefined;
    },

    async loadUnfinished() {
      return unlessEnded(await storedRun($, projectFolder));
    },

    async thisOwner() {
      thisOwner ??= await findThisOwner($, projectFolder);
      return thisOwner;
    },

    ownerPresence: (owner) => findPresence($, projectFolder, owner),

    async becomeOwner(snapshot, seen) {
      const key = storeKey(projectFolder);
      const { value, version } = await $.store.get(key, { isVersioned: true });
      const unfinished = unlessEnded(value as RunSnapshot | undefined);
      if (unfinished?.id !== seen?.id || !sameOwner(unfinished?.owner, seen?.owner)) return false;
      const { isSet } = await $.store.set(key, snapshot, { ifVersion: version });
      if (!isSet) return false;
      await showRun($, snapshot);
      return true;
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
        if (isNotFound(error)) throw new MissingFileError(path);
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

    async folderExists(path) {
      try {
        return (await $.fs.stat(path)).kind === "dir";
      } catch (error) {
        if (isNotFound(error)) return false;
        throw error;
      }
    },

    startProcess: (command, args, environment, folder = projectFolder) =>
      startProcess($, folder, command, args, environment),

    async wait(milliseconds) {
      await $.clock.sleep(milliseconds);
    },

    async now() {
      return $.clock.now();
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

function unlessEnded(run: RunSnapshot | undefined): RunSnapshot | undefined {
  return run?.status === "ended" ? undefined : run;
}

function storeKey(projectFolder: string): string {
  return `folder:${projectFolder}`;
}

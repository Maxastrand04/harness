import type { EngineInterface } from "claude-code";
import { messageOf } from "../../engine/message.ts";
import type { RunOwner, RunSnapshot } from "../../engine/snapshot.ts";
import { MissingFileError } from "../errors/missing-file.ts";
import { UnidentifiedSessionError } from "../errors/unidentified-session.ts";
import type { Host } from "../host.ts";
import { runMessage, tellMainAgent } from "./message.ts";
import { isNotFound } from "./not-found.ts";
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
  let cachedOwner: RunOwner | undefined;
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

    async thisOwner() {
      if (cachedOwner !== undefined) return { ...cachedOwner };
      let output: { exitCode: number; stdout: string; stderr: string };
      try {
        output = await $.process.run(["sh", "-c", "LC_ALL=C TZ=UTC ps -p $PPID -o pid=,lstart="], { cwd: projectFolder });
      } catch (error) {
        throw new UnidentifiedSessionError(messageOf(error));
      }
      if (output.exitCode !== 0) {
        throw new UnidentifiedSessionError(output.stderr.trim() || output.stdout.trim() || `ps exited with ${output.exitCode}`);
      }
      const match = /^(\d+)\s+(.+)$/.exec(output.stdout.trim());
      if (match === null) throw new UnidentifiedSessionError(`unexpected ps output: ${output.stdout.trim()}`);
      cachedOwner = { processId: Number(match[1]), startedAt: match[2]!.trim() };
      return { ...cachedOwner };
    },

    async ownerPresence(owner) {
      let output: { exitCode: number; stdout: string; stderr: string };
      try {
        output = await $.process.run(["env", "LC_ALL=C", "TZ=UTC", "ps", "-p", String(owner.processId), "-o", "lstart="], {
          cwd: projectFolder,
        });
      } catch {
        return "unknown";
      }
      if (output.exitCode !== 0) return output.stderr.trim() === "" ? "gone" : "unknown";
      const startedAt = output.stdout.trim();
      if (startedAt === "") return "gone";
      return startedAt === owner.startedAt ? "exists" : "gone";
    },

    async becomeOwner(snapshot, seen) {
      const key = storeKey(projectFolder);
      const entry = (await ($.store.get as (k: string, opts: { isVersioned: true }) => Promise<{ value: unknown; version: number }>)(
        key,
        { isVersioned: true },
      ));
      const current = entry.value as RunSnapshot | undefined;
      const unfinished = current?.status === "ended" ? undefined : current;
      if (
        unfinished?.id !== seen?.id ||
        unfinished?.owner?.processId !== seen?.owner?.processId ||
        unfinished?.owner?.startedAt !== seen?.owner?.startedAt
      ) {
        return false;
      }
      const result = await (
        $.store.set as (k: string, v: unknown, opts: { ifVersion: number }) => Promise<{ isSet: boolean; version: number }>
      )(key, snapshot, { ifVersion: entry.version });
      if (!result.isSet) return false;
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

    startProcess: (command, args, environment) => startProcess($, projectFolder, command, args, environment),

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

function storeKey(projectFolder: string): string {
  return `folder:${projectFolder}`;
}

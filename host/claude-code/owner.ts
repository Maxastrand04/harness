import type { EngineInterface } from "claude-code";
import { messageOf } from "../../engine/message.ts";
import type { RunOwner } from "../../engine/snapshot.ts";
import { UnidentifiedSessionError } from "../errors/unidentified-session.ts";
import type { OwnerPresence } from "../host.ts";

/**
 * Find the process this Claude Code session runs in, to store as the owner of
 * its runs (ADR-0038). Starts a short `ps` process.
 *
 * @param $ The session's mod interface.
 * @param projectFolder The absolute path of the folder the session started in.
 * @returns The session's process.
 * @throws {UnidentifiedSessionError} `ps` could not be run, or did not name the process.
 */
export async function findThisOwner($: EngineInterface, projectFolder: string): Promise<RunOwner> {
  const { exitCode, stdout, stderr } = await runPs($, projectFolder, ["sh", "-c", "ps -p $PPID -o pid=,lstart="]).catch(
    (error: unknown) => {
      throw new UnidentifiedSessionError(messageOf(error));
    },
  );
  const printed = stdout.trim();
  if (exitCode !== 0) throw new UnidentifiedSessionError(stderr.trim() || printed || `ps exited with ${exitCode}`);
  const [, processId, startedAt] = /^(\d+)\s+(.+)$/.exec(printed) ?? [];
  if (processId === undefined || startedAt === undefined) {
    throw new UnidentifiedSessionError(`unexpected ps output: ${printed}`);
  }
  return { processId: Number(processId), startedAt };
}

/**
 * Find out whether the process of a run's owner still exists. Call it when a
 * stored run names another session (ADR-0038). Starts a short `ps` process.
 *
 * @param $ The session's mod interface.
 * @param projectFolder The absolute path of the folder the session started in.
 * @param owner The owner stored with the run.
 * @returns Whether that process exists, or `unknown` when `ps` could not tell.
 */
export async function findPresence(
  $: EngineInterface,
  projectFolder: string,
  owner: RunOwner,
): Promise<OwnerPresence> {
  try {
    const argv = ["ps", "-p", String(owner.processId), "-o", "lstart="];
    const { exitCode, stdout, stderr } = await runPs($, projectFolder, argv);
    if (exitCode !== 0 && stderr.trim() !== "") return "unknown";
    return exitCode === 0 && stdout.trim() === owner.startedAt ? "exists" : "gone";
  } catch {
    return "unknown";
  }
}

/** Run a `ps` command that spells a start time the same in every session, whatever its time zone and language. */
function runPs($: EngineInterface, projectFolder: string, argv: readonly string[]) {
  return $.process.run(["env", "LC_ALL=C", "TZ=UTC", ...argv], { cwd: projectFolder });
}

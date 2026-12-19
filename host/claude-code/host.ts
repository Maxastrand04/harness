import type { EngineInterface } from "claude-code";
import type { Host } from "../host.ts";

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
  throw new Error("not implemented");
}

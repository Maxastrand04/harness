import type { EngineInterface } from "claude-code";
import type { RunSnapshot } from "../../engine/snapshot.ts";

/**
 * Read the project folder's latest run from session state, as of its last
 * transition. Call it while drawing the pane, which is then drawn again at
 * every later transition.
 *
 * @param $ The session's mod interface, or the drawing hook's.
 * @returns The run's snapshot, or `undefined` when the folder has had none.
 */
export async function currentRun($: EngineInterface): Promise<RunSnapshot | undefined> {
  const entry = await $.state.get({ plugin: "harness", key: "run" });
  return entry.value as RunSnapshot | undefined;
}

import type { EngineInterface } from "claude-code";
import type { RunSnapshot } from "../../engine/snapshot.ts";
/**  Gives session state the `harness.run` key. Types only, so nothing loads at run time. */
import type {} from "./contract.d.ts";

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

/**
 * Put a run into session state, where `currentRun` finds it. Call it at every
 * transition. Whatever drew the run is drawn again.
 *
 * @param $ The session's mod interface.
 * @param run The run's snapshot.
 * @returns Resolves once session state holds the run.
 */
export async function showRun($: EngineInterface, run: RunSnapshot): Promise<void> {
  await $.state.set({ plugin: "harness", key: "run" }, run);
}

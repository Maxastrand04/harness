import type { RunSnapshot } from "../../engine/snapshot.ts";

/**
 * Write what the main agent is told when a run halts or ends. A halt gives the
 * station, the question and how to answer. An end gives the outcome and every
 * denied call per station.
 *
 * @param run The run's snapshot, halted or ended.
 * @returns The message's text.
 */
export function runMessage(run: RunSnapshot): string {
  throw new Error("not implemented");
}

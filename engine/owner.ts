import type { RunOwner } from "./snapshot.ts";

/**
 * Tell whether two owners are the same session. Call it to compare a stored
 * run's owner with this session, or with the owner it had when last read.
 *
 * @param a An owner, or `undefined` for a run stored without one.
 * @param b The owner to compare it with, or `undefined` likewise.
 * @returns `true` when both name the same process, or neither names one.
 */
export function sameOwner(a: RunOwner | undefined, b: RunOwner | undefined): boolean {
  return a?.processId === b?.processId && a?.startedAt === b?.startedAt;
}

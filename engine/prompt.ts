import type { CarriedFailure, RunSnapshot } from "./snapshot.ts";

/**
 * What every station must follow because its session runs with nobody watching
 * and a fixed allow list. Part of every station prompt, before the user's own
 * rules from the global config (ADR-0021).
 */
export const HARNESS_RULES: readonly string[] = [
  "Never ask the user and never wait for an answer. When you need one, end with the result halt and put the question in your report.",
  "Treat a denied tool call as a detour. Find an allowed way to do the same thing, and do not repeat the call.",
  "Run one plain command per shell call, with no pipes, no && and no redirects.",
];

/**
 * Build the full prompt for the station a run has just entered in a new
 * session: its skill, the run's inputs, the harness's rules and the user's, the
 * station's validators, and why the run came back if it did.
 *
 * @param run The run's snapshot, with the station as `current`.
 * @returns The prompt to start the session with.
 */
export function stationPrompt(run: RunSnapshot): string {
  throw new Error("not implemented");
}

/**
 * Tell a station why the run came back. Call it for the last block of a new
 * session's prompt, and for the whole message when the same session resumes.
 *
 * @param failure The failure that led here, with the user's answer if they were asked.
 * @returns The text, with the command to rerun or the failed log to read for each failed validator.
 */
export function failureBlock(failure: CarriedFailure): string {
  throw new Error("not implemented");
}

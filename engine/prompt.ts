import { stationNamed } from "./machine.ts";
import type { CarriedFailure, RunSnapshot } from "./snapshot.ts";
import { logCommand, validatorsOf } from "./validator.ts";
import type { ValidatorFailure } from "./validator.ts";

/**
 * What every station must follow because its session runs with nobody watching
 * and a fixed allow list. Part of every station prompt, before the user's own
 * rules from the global config (ADR-0021).
 */
export const HARNESS_RULES: readonly string[] = [
  "Never ask the user and never wait for an answer. When you need one, end with the result halt and put the question in your report.",
  "Treat a denied tool call as a detour. Find an allowed way to do the same thing, and do not repeat the call.",
  "Run one plain command per shell call, with no pipes, no && and no redirects. The exception is a validator's command, which you run exactly as written.",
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
  const parts = [`Run the ${stationNamed(run.machine, run.current).skill} skill.`];
  const inputs = Object.entries(run.inputs).map(([key, value]) => `- ${key}: ${value}`);
  if (inputs.length > 0) parts.push(["Inputs:", ...inputs].join("\n"));
  const rules = [...HARNESS_RULES, ...(run.machine.stationRules ?? [])];
  parts.push(["Rules:", ...rules.map((rule) => `- ${rule}`)].join("\n"));
  const validation = validationBlock(run);
  if (validation !== undefined) parts.push(validation);
  if (run.carried !== undefined) parts.push(failureBlock(run.carried));
  return parts.join("\n\n");
}

/** The station's validators, or `undefined` when nothing will judge it. */
function validationBlock(run: RunSnapshot): string | undefined {
  const validators = validatorsOf(run.machine, run.current);
  const lines = validators.map(({ name, definition }) =>
    "command" in definition
      ? `- ${name}: the command \`${definition.command}\` must exit 0.`
      : `- ${name}: every CI check on the PR's head commit must pass, so push your commits.`,
  );
  if (lines.length === 0) return undefined;
  if (validators.some(({ definition }) => "command" in definition)) {
    lines.unshift("- Your work must be committed, with no changed or untracked files left.");
  }
  return ["Validation:", "After you report pass, these checks are run on your work.", ...lines].join("\n");
}

/**
 * Tell a station why the run came back. Call it for the last block of a new
 * session's prompt, and for the whole message when the same session resumes.
 *
 * @param failure The failure that led here, with the user's answer if they were asked.
 * @returns The text, with the command to rerun or the failed log to read for each failed validator.
 */
export function failureBlock(failure: CarriedFailure): string {
  const parts = [`The run came back because station "${failure.station}" failed.`];
  if (failure.reason !== undefined) parts.push(`Its reason:\n${failure.reason}`);
  if (failure.validators.length > 0) {
    parts.push(["Failed validators:", ...failure.validators.map(failureLine)].join("\n"));
  }
  if (failure.answer !== undefined) parts.push(`The user was asked about this and answered:\n${failure.answer}`);
  return parts.join("\n\n");
}

function failureLine(failure: ValidatorFailure): string {
  if (failure.kind === "command") {
    return `- ${failure.validator}: \`${failure.command}\` exited ${failure.exitCode} on commit ${failure.commit}. Rerun it to see why.`;
  }
  if (failure.kind === "uncommitted") {
    return `- ${failure.validator}: files were changed or untracked on top of commit ${failure.commit}. See them with \`git status --short\` and commit the ones that belong to your work. If any are not yours, leave them alone and end with the result halt.`;
  }
  const logs = failure.runIds.map((id) => `\`${logCommand(id)}\``).join(", ");
  const read = logs === "" ? "" : ` Read the failed logs with ${logs}.`;
  return `- ${failure.validator}: CI on commit ${failure.commit}. ${failure.reason}.${read}`;
}

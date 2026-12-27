import { stationNamed } from "./machine.ts";
import type { AnsweredQuestion, CarriedFailure, RunSnapshot } from "./snapshot.ts";
import type { ValidatorBrief, ValidatorFailure } from "./validator.ts";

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
 * session: the call of its skill with its option lines, the run's inputs, the
 * harness's rules and the user's, the station's validators, any questions the
 * user already answered for this station, and why the run came back if it did.
 *
 * @param run The run's snapshot, with the station as `current`.
 * @param validators What judges the station, as `validatorBriefs` gives it.
 * @param skillCall The station's skill call, as its runner's `skillCall` spells it.
 * @returns The prompt to start the session with.
 */
export function stationPrompt(run: RunSnapshot, validators: readonly ValidatorBrief[], skillCall: string): string {
  const { options = [] } = stationNamed(run.machine, run.current);
  const parts = [[skillCall, ...options].join("\n")];
  const inputs = Object.entries(run.inputs).map(([key, value]) => `- ${key}: ${value}`);
  if (inputs.length > 0) parts.push(["Inputs:", ...inputs].join("\n"));
  const rules = [...HARNESS_RULES, ...(run.machine.stationRules ?? [])];
  parts.push(["Rules:", ...rules.map((rule) => `- ${rule}`)].join("\n"));
  const validation = validationBlock(validators);
  if (validation !== undefined) parts.push(validation);
  const answers = answersBlock(run.answers[run.current] ?? []);
  if (answers !== undefined) parts.push(answers);
  if (run.carried !== undefined) parts.push(failureBlock(run.carried));
  return parts.join("\n\n");
}

/** Questions the user already answered for this station, or `undefined` when there are none. */
function answersBlock(answers: readonly AnsweredQuestion[]): string | undefined {
  if (answers.length === 0) return undefined;
  const lines = answers.map(({ question, answer }) => `- Q: ${question}\n  A: ${answer}`);
  return ["Answers:", "The user already answered these questions for this station.", ...lines].join("\n");
}

/** The station's validators, or `undefined` when nothing will judge it. */
function validationBlock(validators: readonly ValidatorBrief[]): string | undefined {
  if (validators.length === 0) return undefined;
  const lines = validators.map(({ validator, requirement }) => `- ${validator}: ${requirement}`);
  return ["Validation:", "After you report pass, these checks are run on your work.", ...lines].join("\n");
}

/**
 * Tell a station why the run came back. Call it for the last block of a new
 * session's prompt, and for the whole message when the same session resumes.
 *
 * @param failure The failure that led here, with the user's answer if they were asked.
 * @returns The text, with the reason and the commands to look into it for each failed validator.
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

function failureLine({ validator, reason, commands }: ValidatorFailure): string {
  const line = `- ${validator}: ${reason}.`;
  if (commands.length === 0) return line;
  return `${line} To see what went wrong, run ${commands.map((command) => `\`${command}\``).join(", ")}.`;
}

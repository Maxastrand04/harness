import type { EngineInterface } from "claude-code";
import type { ProblemStep, RunSnapshot } from "../../engine/snapshot.ts";
import type { DeniedCall } from "../../runner/runner.ts";

/**
 * Send the main agent a message. Call it when something happened to a run that
 * the user should hear about. It starts a turn once the chat is idle.
 *
 * @param $ The session's mod interface.
 * @param text The message's text.
 * @returns Resolves once Claude Code has taken the message.
 */
export async function tellMainAgent($: EngineInterface, text: string): Promise<void> {
  await $.clock.sleep(0);
  await $.prompt.submit({ text });
}

/**
 * Write what the main agent is told when a run halts, pauses or ends. A halt
 * gives the station, the question and how to answer. A pause gives the station,
 * the step, what was printed, how to retry and what the main agent may decide
 * itself. An end gives the outcome and every denied call per station.
 *
 * @param run The run's snapshot, halted, paused or ended.
 * @returns The message's text.
 */
export function runMessage(run: RunSnapshot): string {
  if (run.status === "paused") return problemLines(run).join("\n");
  return (run.status === "halted" ? haltLines(run) : endLines(run)).join("\n");
}

function haltLines(run: RunSnapshot): string[] {
  return [
    `Run ${run.id} (${run.machine.name}) halted at station "${run.current}".`,
    run.question ?? "No question was provided.",
    `Ask the user, then call mcp__harness__answer with run "${run.id}" and their answer.`,
  ];
}

const STEP_DESCRIPTIONS: Readonly<Record<ProblemStep, string>> = {
  start: "starting the session",
  resume: "resuming the session",
  session: "running the session",
  validators: "running the validators",
};

function problemLines(run: RunSnapshot): string[] {
  const { problem } = run;
  const station = problem?.station ?? run.current;
  const step = problem === undefined ? "an unknown step" : STEP_DESCRIPTIONS[problem.step];
  const printed = problem?.printed ?? "No output was captured.";
  const lines = [
    `Run ${run.id} (${run.machine.name}) paused on a problem at station "${station}" while ${step}.`,
    printed,
  ];
  if (problem !== undefined && problem.timesInARow >= 3) {
    lines.push(
      `This step has broken ${problem.timesInARow} times in a row. Ask the user how to proceed before retrying again.`,
    );
  } else {
    lines.push("You may fix practical issues yourself, then tell the user what you did.");
  }
  lines.push("Ask the user first if the fix changes the spec, changes a project record, or is destructive.");
  if (problem?.step === "resume") {
    lines.push(
      "If the session cannot be resumed, pass startOver: true to mcp__harness__retry only after the user has agreed.",
    );
  }
  lines.push(`When ready, call mcp__harness__retry with run "${run.id}".`);
  return lines;
}

function endLines(run: RunSnapshot): string[] {
  const denied = Object.entries(run.denied).flatMap(([station, calls]) => [`- ${station}:`, ...calls.map(deniedLine)]);
  return [
    `Run ${run.id} (${run.machine.name}) ended with outcome: ${run.outcome} (station "${run.current}").`,
    ...(run.question === undefined ? [] : [run.question]),
    ...(denied.length === 0 ? [] : ["Denied calls:", ...denied]),
  ];
}

function deniedLine({ tool, target }: DeniedCall): string {
  return `  - ${target === undefined ? tool : `${tool}(${target})`}`;
}

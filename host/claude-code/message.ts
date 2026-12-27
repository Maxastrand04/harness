import type { EngineInterface } from "claude-code";
import type { RunSnapshot } from "../../engine/snapshot.ts";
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

function problemLines(run: RunSnapshot): string[] {
  throw new Error("not implemented");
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

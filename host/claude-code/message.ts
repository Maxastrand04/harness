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
  if (run.status === "halted") {
    return [
      `Run ${run.id} (${run.machine.name}) halted at station "${run.current}".`,
      run.question ?? "No question was provided.",
      `Ask the user, then call mcp__harness__answer with run "${run.id}" and their answer.`,
    ].join("\n");
  }
  const outcome = run.outcome ?? "ended";
  const lines = [`Run ${run.id} (${run.machine.name}) ended with outcome: ${outcome} (station "${run.current}").`];
  if (run.question !== undefined) lines.push(run.question);
  const deniedEntries = Object.entries(run.denied).filter(([, calls]) => calls.length > 0);
  if (deniedEntries.length > 0) {
    lines.push("Denied calls:");
    for (const [station, calls] of deniedEntries) {
      lines.push(`- ${station}:`);
      for (const call of calls) {
        lines.push(`  - ${call.target === undefined ? call.tool : `${call.tool}(${call.target})`}`);
      }
    }
  }
  return lines.join("\n");
}

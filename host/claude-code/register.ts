import type { Register } from "claude-code";
import { messageOf } from "../../engine/message.ts";
import { claudeCodeHost, restoreRun } from "./host.ts";
import { tellMainAgent } from "./message.ts";
import { drawPane, openPane } from "./pane.tsx";
import { parseRunCommand } from "./run-command.ts";
import { Runs } from "./runs.ts";
import { ANSWER_TOOL, END_TOOL, PANE_COMMAND, RUN_COMMAND, START_TOOL } from "./tools.ts";

const NOT_STARTED = "Harness session has not started";

/**
 * Load the harness into a Claude Code session. Claude Code calls it when the
 * mod loads. Once the session starts, it restores the folder's stored run and
 * registers the `/run` and `/harness` commands and the start, answer and end
 * tools. It draws the pane, which a new run or `/harness` opens.
 *
 * @param on Adds a hook to the session.
 * @returns Nothing.
 */
export const register: Register = (on) => {
  let runs: Runs | undefined;

  on("session.start", async ($, e, next) => {
    const result = await next(e);
    const projectFolder = result.cwd;
    runs = new Runs(claudeCodeHost($, projectFolder), projectFolder, (text) => tellMainAgent($, text));
    await restoreRun($, projectFolder);

    await $.command.register(RUN_COMMAND);
    await $.command.register(PANE_COMMAND);
    await $.tool.register(START_TOOL);
    await $.tool.register(ANSWER_TOOL);
    await $.tool.register(END_TOOL);
    return result;
  });

  on("ui.render", { component: "Pane" }, ($, e) => drawPane($, e));

  on("command.run", { command: PANE_COMMAND.name }, async ($) => {
    await openPane($);
    return { text: "" };
  });

  on("command.run", { command: RUN_COMMAND.name }, async ($, e) => {
    if (runs === undefined) return { text: NOT_STARTED };
    try {
      const { machine, inputs } = parseRunCommand(e.args ?? "");
      const id = await runs.start(machine, inputs);
      await openPane($);
      return { text: `Started run ${id}` };
    } catch (error) {
      return { text: messageOf(error) };
    }
  });

  on("tool.call", { tool: "mcp__harness__start" }, ($, e) =>
    toolResult(runs, async (started) => {
      const { machine, inputs = {} } = e as unknown as { machine: string; inputs?: Readonly<Record<string, string>> };
      const id = await started.start(machine, inputs);
      await openPane($);
      return { id };
    }),
  );

  on("tool.call", { tool: "mcp__harness__answer" }, (_, e) =>
    toolResult(runs, async (started) => {
      const { run, answer } = e as unknown as { run: string; answer: string };
      await started.answer(run, answer);
      return { ok: true };
    }),
  );

  on("tool.call", { tool: "mcp__harness__end" }, (_, e) =>
    toolResult(runs, async (started) => {
      const { run } = e as unknown as { run: string };
      await started.end(run);
      return { ok: true };
    }),
  );
};

/** What a tool call gives the main agent: what the work returned, or why it was refused. */
async function toolResult<T>(
  runs: Runs | undefined,
  work: (runs: Runs) => Promise<T>,
): Promise<{ result: T } | { deny: string }> {
  if (runs === undefined) return { deny: NOT_STARTED };
  try {
    return { result: await work(runs) };
  } catch (error) {
    return { deny: messageOf(error) };
  }
}

import type { EngineInterface, Register } from "claude-code";
import { messageOf } from "../../engine/message.ts";
import { parseRunCommand } from "../run-command.ts";
import { Runs } from "../runs.ts";
import type { RunRequest } from "../runs.ts";
import { claudeCodeHost, restoreRun } from "./host.ts";
import { loadKeybindings } from "./keybindings.ts";
import { handleFocus, handleKey } from "./keys.ts";
import { tellMainAgent } from "./message.ts";
import { PANE_ID, PaneControl, drawPane, keepTimerTicking, openPane } from "./pane.tsx";
import { ANSWER_TOOL, END_TOOL, PANE_COMMAND, RETRY_TOOL, RUN_COMMAND, START_TOOL, TAKE_OVER_TOOL } from "./tools.ts";

const NOT_STARTED = "Harness session has not started";

/**
 * Load the harness into a Claude Code session. Claude Code calls it when the
 * mod loads. Once the session starts, it restores the folder's stored run, takes
 * it over when its owner is gone, and registers the harness's commands and agent
 * tools. It draws the pane, which also acts on runs.
 *
 * @param on Adds a hook to the session.
 * @returns Nothing.
 */
export const register: Register = (on) => {
  let runs: Runs | undefined;
  const control = new PaneControl();

  on("session.start", async ($, e, next) => {
    const result = await next(e);
    const projectFolder = result.cwd;
    const host = claudeCodeHost($, projectFolder);
    runs = new Runs(host, projectFolder, (text) => tellMainAgent($, text));
    control.runs = runs;
    control.chords = await loadKeybindings(host, (text) => void $.ui.toast(text));
    await restoreRun($, projectFolder);
    if (!(await isStationSession($))) {
      try {
        await runs.recover();
      } catch (error) {
        void tellMainAgent($, `Could not recover run: ${messageOf(error)}`).catch(() => {});
      }
    }
    keepTimerTicking($, control);

    await $.command.register(RUN_COMMAND);
    await $.command.register(PANE_COMMAND);
    await $.tool.register(START_TOOL);
    await $.tool.register(ANSWER_TOOL);
    await $.tool.register(RETRY_TOOL);
    await $.tool.register(END_TOOL);
    await $.tool.register(TAKE_OVER_TOOL);
    return result;
  });

  on("ui.render", { component: "Pane" }, ($, e) => drawPane($, e, control));

  on("ui.key", ($, e, next) => handleKey($, e, next, control));

  on("ui.focus", { component: "Pane", requestId: PANE_ID }, (_, e, next) => handleFocus(e, next, control));

  on("command.run", { command: PANE_COMMAND.name }, async ($) => {
    await openPane($);
    return { text: "" };
  });

  on("command.run", { command: RUN_COMMAND.name }, async ($, e) => {
    if (runs === undefined) return { text: NOT_STARTED };
    try {
      const id = await startInPane($, runs, parseRunCommand(e.args ?? ""), control);
      return { text: `Started run ${id}` };
    } catch (error) {
      return { text: messageOf(error) };
    }
  });

  on("tool.call", { tool: "mcp__harness__start" }, ($, e) =>
    toolResult(runs, async (started) => {
      const { machine, branch, inputs = {} } = e as unknown as {
        machine: string;
        branch?: string;
        inputs?: Readonly<Record<string, string>>;
      };
      const id = await startInPane($, started, { machine, branch, inputs }, control);
      return `Started run ${id}`;
    }),
  );

  on("tool.call", { tool: "mcp__harness__answer" }, (_, e) =>
    toolResult(runs, async (started) => {
      const { run, answer } = e as unknown as { run: string; answer: string };
      await started.answer(run, answer);
      control.reset();
      return `Answered run ${run}`;
    }),
  );

  on("tool.call", { tool: "mcp__harness__retry" }, (_, e) =>
    toolResult(runs, async (started) => {
      const { run, startOver = false } = e as unknown as { run: string; startOver?: boolean };
      await started.retry(run, startOver);
      control.reset();
      return `Retried run ${run}`;
    }),
  );

  on("tool.call", { tool: "mcp__harness__end" }, (_, e) =>
    toolResult(runs, async (started) => {
      const { run } = e as unknown as { run: string };
      await started.end(run);
      control.reset();
      return `Ended run ${run}`;
    }),
  );

  on("tool.call", { tool: "mcp__harness__take_over" }, async ($, e) => {
    if (await isStationSession($)) {
      return { deny: "A station's own agent session cannot take over a run." };
    }
    return toolResult(runs, async (started) => {
      const { run } = e as unknown as { run: string };
      const snapshot = await started.takeOver(run);
      control.reset();
      const { id, status, current, question, problem } = snapshot;
      return [
        `Took over run ${id}. It is ${status} at station "${current}".`,
        ...(question === undefined ? [] : [`Question: ${question}`]),
        ...(problem === undefined ? [] : [`Problem at step "${problem.step}": ${problem.printed}`]),
      ].join("\n");
    });
  });
};

/** Whether this is a station's own agent session, which `startProcess` marks and which must never own a run. */
async function isStationSession($: EngineInterface): Promise<boolean> {
  return (await $.env.get("HARNESS_CHILD")) === "1";
}

/** Start a run, clear pane state and open the pane on it. A refused start opens nothing. */
async function startInPane(
  $: EngineInterface,
  runs: Runs,
  request: RunRequest,
  control: PaneControl,
): Promise<string> {
  if (await isStationSession($)) {
    throw new Error("A station's own agent session cannot start a run.");
  }
  const id = await runs.start(request);
  control.reset();
  await openPane($);
  return id;
}

/** What a tool call gives the main agent: the work's reply, or why it was refused. */
async function toolResult(
  runs: Runs | undefined,
  work: (runs: Runs) => Promise<string>,
): Promise<{ result: string } | { deny: string }> {
  if (runs === undefined) return { deny: NOT_STARTED };
  try {
    return { result: await work(runs) };
  } catch (error) {
    return { deny: messageOf(error) };
  }
}

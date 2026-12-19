import type { Register } from "claude-code";
import { messageOf } from "../../engine/message.ts";
import type { RunSnapshot } from "../../engine/snapshot.ts";
import { claudeCodeHost, folderRunKey } from "./host.ts";
import { parseRunCommand } from "./run-command.ts";
import { Runs } from "./runs.ts";
import { ANSWER_TOOL, END_TOOL, RUN_COMMAND, START_TOOL } from "./tools.ts";

/**
 * Load the harness into a Claude Code session. Claude Code calls it when the
 * mod loads. Once the session starts, it puts the folder's stored run back into
 * session state, registers the `/run` command and the start, answer and end
 * tools, and answers them through one `Runs`.
 *
 * @param on Adds a hook to the session.
 * @returns Nothing.
 */
export const register: Register = (on) => {
  let runs: Runs | undefined;

  on("session.start", async ($, e, next) => {
    const result = await next(e);
    const projectFolder = result.cwd;
    const host = claudeCodeHost($, projectFolder);
    const tell = async (text: string): Promise<void> => {
      await $.clock.sleep(0);
      await $.prompt.submit({ text });
    };
    runs = new Runs(host, projectFolder, tell);

    const stored = (await $.store.get(folderRunKey(projectFolder))) as RunSnapshot | undefined;
    if (stored !== undefined) {
      await $.state.set({ plugin: "harness", key: "run" }, stored);
    }

    await $.command.register(RUN_COMMAND);
    await $.tool.register(START_TOOL);
    await $.tool.register(ANSWER_TOOL);
    await $.tool.register(END_TOOL);
    return result;
  });

  on("command.run", { command: RUN_COMMAND.name }, async (_, e) => {
    if (runs === undefined) return { text: "Harness session has not started" };
    try {
      const parsed = parseRunCommand(e.args ?? "");
      const id = await runs.start(parsed.machine, parsed.inputs);
      return { text: `Started run ${id}` };
    } catch (error) {
      return { text: messageOf(error) };
    }
  });

  on("tool.call", { tool: "mcp__harness__start" }, async (_, e) => {
    if (runs === undefined) return { deny: "Harness session has not started" };
    try {
      const input = e as unknown as { machine: string; inputs?: Readonly<Record<string, string>> };
      const id = await runs.start(input.machine, input.inputs ?? {});
      return { result: { id } };
    } catch (error) {
      return { deny: messageOf(error) };
    }
  });

  on("tool.call", { tool: "mcp__harness__answer" }, async (_, e) => {
    if (runs === undefined) return { deny: "Harness session has not started" };
    try {
      const input = e as unknown as { run: string; answer: string };
      await runs.answer(input.run, input.answer);
      return { result: { ok: true } };
    } catch (error) {
      return { deny: messageOf(error) };
    }
  });

  on("tool.call", { tool: "mcp__harness__end" }, async (_, e) => {
    if (runs === undefined) return { deny: "Harness session has not started" };
    try {
      const input = e as unknown as { run: string };
      await runs.end(input.run);
      return { result: { ok: true } };
    } catch (error) {
      return { deny: messageOf(error) };
    }
  });
};

import type { CommandSpec, ToolSpec } from "claude-code";

/** The command the user starts a run with. `parseRunCommand` reads what follows its name. */
export const RUN_COMMAND: CommandSpec = {
  name: "run",
  description: "Start a run of a state machine from your harness config",
  argumentHint: '<state machine> [--branch name] [input=value] [input="two words"]',
};

/** The command the user opens the pane with, whether or not the folder has had a run. */
export const PANE_COMMAND: CommandSpec = {
  name: "harness",
  description: "Open the harness pane, which shows where this folder's run stands",
};

/** The tool the main agent starts a run with. Claude Code lists it as `mcp__harness__start`. */
export const START_TOOL: ToolSpec = {
  name: "start",
  description:
    "Start a run of a state machine from the user's harness config in this project folder. Returns the run's id at once, while its stations work in the background. A message tells you when the run halts with a question, pauses on a problem or ends, so do not wait or poll for it.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["machine"],
    properties: {
      machine: { type: "string", description: "The state machine's name in the config." },
      branch: {
        type: "string",
        description:
          "The existing git branch the run works on, in a worktree of its own. Required when the project's .harness/config.json sets worktrees to true, and refused otherwise. Use the branch the user or your instructions named, and never make one up.",
      },
      inputs: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "A value for each input the state machine declares, keyed by the input's name.",
      },
    },
  },
};

/** The tool the main agent answers a halted run with. Claude Code lists it as `mcp__harness__answer`. */
export const ANSWER_TOOL: ToolSpec = {
  name: "answer",
  description:
    "Give a halted run the user's answer to its question, so it continues. Ask the user first and pass on what they said. Never answer for them.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["run", "answer"],
    properties: {
      run: { type: "string", description: "The run's id, as the halt message gave it." },
      answer: { type: "string", description: "The user's answer." },
    },
  },
};

/** The tool the main agent retries a paused run with. Claude Code lists it as `mcp__harness__retry`. */
export const RETRY_TOOL: ToolSpec = {
  name: "retry",
  description:
    "Repeat the step a paused run broke on, once you have fixed the problem, so the run carries on. Tell the user what you did. For a run that halted with a question, use answer instead.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["run"],
    properties: {
      run: { type: "string", description: "The run's id, as the problem message gave it." },
      startOver: {
        type: "boolean",
        description:
          "Run the station again in a new session instead of repeating the step. It can redo work already done, so set it only after the user has agreed. Defaults to false.",
      },
    },
  },
};

/** The tool the main agent takes over a run with once its owner is gone. Claude Code lists it as `mcp__harness__take_over`. */
export const TAKE_OVER_TOOL: ToolSpec = {
  name: "take_over",
  description:
    "Take over this project folder's unfinished run when the session that owned it is gone, so this session can act on it. Returns where the run stands, with its question or problem if it waits on one. A run that was cut off carries on by itself. If it is refused because another session owns the run, leave the run alone and tell the user.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["run"],
    properties: { run: { type: "string", description: "The run's id, as the refusal gave it." } },
  },
};

/** The tool the main agent ends an unfinished run with. Claude Code lists it as `mcp__harness__end`. */
export const END_TOOL: ToolSpec = {
  name: "end",
  description:
    "End a run the user no longer wants, whether it is working, halted or paused. Stops its station. A message with the run's outcome and denied calls follows.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["run"],
    properties: { run: { type: "string", description: "The run's id." } },
  },
};

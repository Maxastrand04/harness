import type { RunnerSettings } from "../../engine/config.ts";
import type { AgentHook } from "../../engine/machine.ts";
import type { Host } from "../../host/host.ts";
import { NO_SUCH_COMMAND } from "../../host/process.ts";
import { SessionDiedError } from "../errors/session-died.ts";
import { SessionFailedError } from "../errors/session-failed.ts";
import { REPORT_SCHEMA, distinctCalls } from "../runner.ts";
import type { DeniedCall, Runner, RunnerFactory, StationReport, StationRequest } from "../runner.ts";
import { answerIn, finished, modelRejected, printedBy, readSession, refusedCalls, sessionUnknown } from "./output.ts";
import type { SessionOutput } from "./output.ts";
import { BASE_PERMISSIONS, commandsIn, covered, homePath, parseRule } from "./permissions.ts";
import type { Folders, Permissions } from "./permissions.ts";

const COMMAND = "claude";

/** The tool Claude Code uses to accept a session's `--json-schema` report (ADR-0035). */
const REPORT_TOOL = "StructuredOutput";

/** Hook events Claude Code recognizes. */
const CLAUDE_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "PostToolUse",
  "PostToolBatch",
  "PostToolUseFailure",
  "PermissionRequest",
  "UserPromptSubmit",
  "Notification",
  "Stop",
  "StopFailure",
  "Interrupt",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "Setup",
  "SessionStart",
  "SessionEnd",
  "TeammateIdle",
  "TaskCreated",
  "TaskCompleted",
  "ConfigChange",
  "WorktreeCreate",
  "WorktreeRemove",
  "InstructionsLoaded",
  "Elicitation",
  "ElicitationResult",
  "CwdChanged",
  "FileChanged",
  "PermissionDenied",
]);

/**
 * Make the runner that runs stations in headless Claude Code sessions. Call it
 * when building the runner table, with the settings `loadConfig` returned for
 * this runner. Before the config is loaded, pass empty settings, since
 * `installed` and `agentHookProblem` read none. User and project settings still load.
 *
 * @param settings The user's allow and deny rules, extra folders and budget, laid over `BASE_PERMISSIONS`.
 * @returns The factory the runner table holds, which builds the runner on a host.
 */
export function claudeRunner(settings: RunnerSettings): RunnerFactory {
  return (host: Host): Runner => ({
    run: (request) => runSession(host, settings, request, undefined),
    resume: (request) => runSession(host, settings, request, request.sessionId),
    async installed() {
      const process = host.startProcess(COMMAND, ["--version"]);
      return (await readSession(process)).exit === 0;
    },
    agentHookProblem(hook) {
      if (!CLAUDE_HOOK_EVENTS.has(hook.event)) {
        return `Claude Code has no hook event "${hook.event}"`;
      }
      return undefined;
    },
    skillCall: (skill) => `/${skill}`,
  });
}

/** The base lists with the config's and the station's rules laid over them (ADR-0002). */
function permissionsFor(settings: RunnerSettings, station: readonly string[]): Permissions {
  const kept = BASE_PERMISSIONS.deny.filter((rule) => !settings.allow.includes(rule));
  return {
    allow: unique([...BASE_PERMISSIONS.allow, ...settings.allow, ...station]),
    deny: unique([...kept, ...settings.deny]),
    extraFolders: unique([...BASE_PERMISSIONS.extraFolders, ...settings.extraFolders]),
  };
}

/** An allow rule for each part of each command, since Claude checks the parts of a joined command one by one. */
function rulesFor(commands: readonly string[]): string[] {
  return commands.flatMap(commandsIn).map((part) => `Bash(${part})`);
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

function guidance({ allow, deny, extraFolders }: Permissions): string {
  const list = (items: readonly string[]): string => items.map((item) => `- ${item}`).join("\n");
  return [
    "What this session may and may not do. A call that no allow rule covers is refused, and nobody can approve it.",
    "A rule is a tool's name, narrowed by what stands in brackets. A final `:*` means any arguments may follow.",
    `Allowed:\n${list(allow)}`,
    `Denied, whatever is allowed:\n${list(deny)}`,
    `Folders outside the project you may read:\n${list(extraFolders)}`,
    "Run a skill's script through the `~/.claude/skills` path, never through the folder a link there points to.",
  ].join("\n\n");
}

/** One entry under an event in the `hooks` section of Claude Code's settings. */
interface ClaudeHookEntry {
  readonly matcher: string | undefined;
  readonly hooks: readonly { readonly type: "command"; readonly command: string }[];
}

/** Build the `--settings` JSON carrying the station's agent hooks, or `undefined` when there are none. */
function hookSettingsFor(agentHooks: readonly AgentHook[]): string | undefined {
  if (agentHooks.length === 0) return undefined;
  const hooks = Object.create(null) as Record<string, ClaudeHookEntry[]>;
  for (const { event, matcher, command } of agentHooks.map(asClaudeHook)) {
    (hooks[event] ??= []).push({ matcher, hooks: [{ type: "command", command }] });
  }
  return JSON.stringify({ hooks });
}

/** The hook as Claude Code has to get it. A `Stop` hook moves to the call that hands in the report (ADR-0035). */
function asClaudeHook(hook: AgentHook): AgentHook {
  return hook.event === "Stop" ? { ...hook, event: "PreToolUse", matcher: REPORT_TOOL } : hook;
}

function argumentsFor(
  settings: RunnerSettings,
  permissions: Permissions,
  home: string,
  request: StationRequest,
  resumed: string | undefined,
): string[] {
  const { allow, deny, extraFolders } = permissions;
  const listed = (flag: string, values: readonly string[]): string[] => (values.length > 0 ? [flag, ...values] : []);
  const hookSettings = hookSettingsFor(request.agentHooks);
  return [
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    request.model,
    ...(settings.budget === undefined ? [] : ["--max-budget-usd", String(settings.budget)]),
    ...(resumed === undefined ? [] : ["--resume", resumed]),
    ...(hookSettings === undefined ? [] : ["--settings", hookSettings]),
    "--strict-mcp-config",
    "--permission-mode",
    "dontAsk",
    "--json-schema",
    JSON.stringify(REPORT_SCHEMA),
    "--tools",
    unique(allow.map((rule) => parseRule(rule).tool)).join(","),
    ...listed("--add-dir", extraFolders.map((folder) => homePath(folder, home) ?? folder)),
    ...listed("--allowedTools", allow),
    ...listed("--disallowedTools", deny),
    "--append-system-prompt",
    guidance(permissions),
    "--",
    request.prompt,
  ];
}

async function runSession(
  host: Host,
  settings: RunnerSettings,
  request: StationRequest,
  resumed: string | undefined,
): Promise<StationReport> {
  const permissions = permissionsFor(settings, [...request.allow, ...rulesFor(request.commands)]);
  const home = await host.homeFolder();
  const args = argumentsFor(settings, permissions, home, request, resumed);
  const output = await readSession(host.startProcess(COMMAND, args), request.onSession);
  const sessionId = usableSession(output, request.model, resumed);
  const denied = deniedCalls(output, permissions, { home, project: output.cwd });

  const answer = finished(output) ? answerIn(output) : undefined;
  if (answer !== undefined) return { ...answer, sessionId, denied };
  const reason = finished(output)
    ? "Claude's final message does not match the report schema"
    : `Claude's session ended early with exit code ${output.exit}`;
  throw new SessionDiedError(reason, sessionId, printedBy(output), denied);
}

/**
 * The session an answer or a retry can resume.
 *
 * @throws {SessionFailedError} There is none, or it is not the one asked for, or Claude rejected the model.
 */
function usableSession(output: SessionOutput, model: string, resumed: string | undefined): string {
  const fail = (problem: string): never => {
    throw new SessionFailedError(problem, printedBy(output));
  };
  const { sessionId, exit } = output;
  if (sessionId === undefined) {
    if (exit === NO_SUCH_COMMAND) return fail("The claude command is missing");
    return fail(`Claude ended with exit code ${exit} without a session`);
  }
  if (sessionUnknown(output)) return fail(`Claude has no session "${sessionId}"`);
  if (resumed !== undefined && sessionId !== resumed) {
    return fail(`Claude did not resume session "${resumed}" but started "${sessionId}"`);
  }
  if (modelRejected(output)) return fail(`Claude rejected the model "${model}"`);
  return sessionId;
}

/** Each distinct refused call that neither list settles, in the order first asked. */
function deniedCalls(output: SessionOutput, permissions: Permissions, folders: Folders): DeniedCall[] {
  return distinctCalls(refusedCalls(output)).filter(
    (call) => call.tool !== REPORT_TOOL && !covered(call, permissions, folders),
  );
}

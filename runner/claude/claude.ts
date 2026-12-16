import type { RunnerSettings } from "../../engine/config.ts";
import type { Host } from "../../host/host.ts";
import { SessionFailedError } from "../errors/session-failed.ts";
import { REPORT_SCHEMA } from "../runner.ts";
import type { DeniedCall, Runner, RunnerFactory, StationReport, StationRequest } from "../runner.ts";
import { answerIn, finished, printedBy, readSession, refusedCalls } from "./output.ts";
import type { SessionOutput } from "./output.ts";
import { BASE_PERMISSIONS } from "./permissions.ts";
import { covered, parseRule } from "./rules.ts";
import type { Folders } from "./rules.ts";

const COMMAND = "claude";
/** The exit code a host gives for a command that does not exist. */
const NO_SUCH_COMMAND = 127;

/** The lists and folders one session runs under. */
interface Permissions {
  readonly allow: readonly string[];
  readonly deny: readonly string[];
  readonly folders: readonly string[];
}

/**
 * Make the runner that runs stations in headless Claude Code sessions. Call it
 * when building the runner table, with the settings `loadConfig` returned for
 * this runner. Before the config is loaded, pass empty settings, since
 * `installed` reads none.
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
  });
}

/** The base lists with the config's and the station's rules laid over them (ADR-0002). */
function permissionsFor(settings: RunnerSettings, station: readonly string[]): Permissions {
  const kept = BASE_PERMISSIONS.deny.filter((rule) => !settings.allow.includes(rule));
  return {
    allow: unique([...BASE_PERMISSIONS.allow, ...settings.allow, ...station]),
    deny: unique([...kept, ...settings.deny]),
    folders: unique([...BASE_PERMISSIONS.extraFolders, ...settings.extraFolders]),
  };
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

function guidance({ allow, deny, folders }: Permissions): string {
  const list = (items: readonly string[]): string => items.map((item) => `- ${item}`).join("\n");
  return [
    "What this session may and may not do. A call that no allow rule covers is refused, and nobody can approve it.",
    "A rule is a tool's name, narrowed by what stands in brackets. A final `:*` means any arguments may follow.",
    `Allowed:\n${list(allow)}`,
    `Denied, whatever is allowed:\n${list(deny)}`,
    `Folders outside the project you may read:\n${list(folders)}`,
    "Run a skill's script through the `~/.claude/skills` path, never through the folder a link there points to.",
  ].join("\n\n");
}

function argumentsFor(
  settings: RunnerSettings,
  permissions: Permissions,
  home: string,
  request: StationRequest,
  resumed: string | undefined,
): string[] {
  const { allow, deny, folders } = permissions;
  const listed = (flag: string, values: readonly string[]): string[] => (values.length > 0 ? [flag, ...values] : []);
  const expanded = folders.map((folder) => (folder === "~" || folder.startsWith("~/") ? home + folder.slice(1) : folder));
  return [
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    request.model,
    ...(settings.budget === undefined ? [] : ["--max-budget-usd", String(settings.budget)]),
    ...(resumed === undefined ? [] : ["--resume", resumed]),
    "--strict-mcp-config",
    "--permission-mode",
    "dontAsk",
    "--json-schema",
    JSON.stringify(REPORT_SCHEMA),
    "--tools",
    unique(allow.map((rule) => parseRule(rule).tool)).join(","),
    ...listed("--add-dir", expanded),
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
  const permissions = permissionsFor(settings, request.allow);
  const home = await host.homeFolder();
  const args = argumentsFor(settings, permissions, home, request, resumed);
  const output = await readSession(host.startProcess(COMMAND, args));
  const sessionId = usableSession(output, request.model, resumed);
  const denied = deniedCalls(output, permissions, { home, project: output.cwd });

  const answer = finished(output) ? answerIn(output) : undefined;
  if (answer !== undefined) return { ...answer, sessionId, denied };
  const reason = finished(output)
    ? "Claude's final message does not match the report schema"
    : `Claude's session ended early with exit code ${output.exit}`;
  return { result: "halt", reason, question: `${reason}:\n${printedBy(output)}`, sessionId, denied };
}

/**
 * The session an answer can resume.
 *
 * @throws {SessionFailedError} There is none, or it is not the one asked for, or Claude rejected the model.
 */
function usableSession(output: SessionOutput, model: string, resumed: string | undefined): string {
  const fail = (problem: string): never => {
    throw new SessionFailedError(problem, printedBy(output));
  };
  const { sessionId, closing, exit } = output;
  if (sessionId === undefined) {
    if (exit === NO_SUCH_COMMAND) return fail("The claude command is missing");
    return fail(`Claude ended with exit code ${exit} without a session`);
  }
  if (resumed !== undefined && sessionId !== resumed) {
    return fail(`Claude did not resume session "${resumed}" but started "${sessionId}"`);
  }
  // Claude answers a model it does not know with the API's "not found".
  if (closing?.["is_error"] === true && closing["api_error_status"] === 404) {
    return fail(`Claude rejected the model "${model}"`);
  }
  return sessionId;
}

/** Each distinct refused call that neither list settles, in the order first asked. */
function deniedCalls(output: SessionOutput, permissions: Permissions, folders: Folders): DeniedCall[] {
  const distinct = new Map(refusedCalls(output).map((call) => [JSON.stringify([call.tool, call.target]), call]));
  return [...distinct.values()].filter((call) => !covered(call, permissions.allow, permissions.deny, folders));
}

import type { HostProcess } from "../../host/host.ts";
import type { DeniedCall, StationReport } from "../runner.ts";

type Message = Record<string, unknown>;

/**
 * The API's "not found" status. Claude does not label a rejected model any
 * other way, so we currently treat any 404 API error as a rejected model;
 * another 404 from the API would be reported the same way.
 */
const UNKNOWN_MODEL_STATUS = 404;

/** Why Claude says it could not start when it was asked to resume an id it does not have. */
const UNKNOWN_SESSION = "resume_target_not_found";

/** What one `claude` process printed with `--output-format stream-json`, and how it exited. */
export interface SessionOutput {
  readonly sessionId: string | undefined;
  /** The folder the session worked in, empty when Claude never said. */
  readonly cwd: string;
  /** The message the session closed with. */
  readonly closing: Message | undefined;
  /** The lines that are not Claude's messages, such as warnings and crash reports. */
  readonly stray: readonly string[];
  readonly lastLine: string;
  readonly exit: number;
}

function isObject(value: unknown): value is Message {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageIn(line: string): Message | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the message says Claude has no session with the id it was asked to resume. */
function refusesResume(message: Message): boolean {
  return message["startup_failure_reason"] === UNKNOWN_SESSION;
}

/**
 * Read a `claude` process to its end. Call it on every process the runner
 * starts, before asking anything about how the session went.
 *
 * @param process The running process.
 * @param onSession Called once as soon as Claude prints a started session's id.
 * @returns What it printed and how it exited.
 */
export async function readSession(
  process: HostProcess,
  onSession?: (sessionId: string) => void,
): Promise<SessionOutput> {
  let sessionId: string | undefined;
  let notified = false;
  let cwd = "";
  let closing: Message | undefined;
  let lastLine = "";
  const stray: string[] = [];
  for await (const line of process.output) {
    if (line.trim() === "") continue;
    lastLine = line;
    const message = messageIn(line);
    if (message === undefined) {
      stray.push(line);
      continue;
    }
    if (typeof message["session_id"] === "string") {
      sessionId = message["session_id"];
      if (!notified && !refusesResume(message)) {
        notified = true;
        onSession?.(sessionId);
      }
    }
    if (message["type"] === "system" && typeof message["cwd"] === "string") cwd = message["cwd"];
    if (message["type"] === "result") closing = message;
  }
  return { sessionId, cwd, closing, stray, lastLine, exit: await process.exited };
}

/**
 * Pick out what Claude said about a session that did not end well, to show the user.
 *
 * @param output What the session printed.
 * @returns Claude's errors and stray lines, one per line, or the last line printed when there are none.
 */
export function printedBy(output: SessionOutput): string {
  const { closing, stray, lastLine } = output;
  const said: string[] = [...stray];
  if (closing?.["is_error"] === true) {
    const errors = Array.isArray(closing["errors"]) ? closing["errors"].map(String) : [];
    if (errors.length > 0) said.push(...errors);
    else if (typeof closing["result"] === "string" && closing["result"] !== "") said.push(closing["result"]);
  }
  // Claude can print an error as a plain line and repeat it in its closing message.
  return said.length > 0 ? [...new Set(said)].join("\n") : lastLine;
}

/**
 * Check whether the session ran to its end without an error.
 *
 * @param output What the session printed.
 * @returns `true` when its final message can be read as a report.
 */
export function finished(output: SessionOutput): boolean {
  const { closing, exit } = output;
  return exit === 0 && closing?.["subtype"] === "success" && closing["is_error"] !== true;
}

/**
 * Check whether Claude refused to run on the model it was given.
 *
 * @param output What the session printed.
 * @returns `true` when the session closed on an unknown model.
 */
export function modelRejected(output: SessionOutput): boolean {
  const { closing } = output;
  return closing?.["is_error"] === true && closing["api_error_status"] === UNKNOWN_MODEL_STATUS;
}

/**
 * Check whether Claude has no session with the id it was asked to resume. Its
 * closing message carries that id all the same, so the id alone proves nothing.
 *
 * @param output What the session printed.
 * @returns `true` when there is no session to continue.
 */
export function sessionUnknown(output: SessionOutput): boolean {
  return output.closing !== undefined && refusesResume(output.closing);
}

/**
 * Read the part of the report the model wrote. Call it on a session that finished.
 *
 * @param output What the session printed.
 * @returns The result, reason and question, or `undefined` when they do not match `REPORT_SCHEMA`.
 */
export function answerIn(output: SessionOutput): Pick<StationReport, "result" | "reason" | "question"> | undefined {
  const answer = output.closing?.["structured_output"];
  if (!isObject(answer) || Object.keys(answer).length !== 3) return undefined;
  const { result, reason, question } = answer;
  if (result !== "pass" && result !== "fail" && result !== "halt") return undefined;
  if (typeof reason !== "string" || (question !== null && typeof question !== "string")) return undefined;
  return { result, reason, question: question ?? undefined };
}

/**
 * List the calls the session was refused, whether or not a rule covers them.
 *
 * @param output What the session printed.
 * @returns Every refused call in the order asked, repeats included.
 */
export function refusedCalls(output: SessionOutput): DeniedCall[] {
  const denials = output.closing?.["permission_denials"];
  if (!Array.isArray(denials)) return [];
  return denials.filter(isObject).map((denial) => {
    const input = isObject(denial["tool_input"]) ? denial["tool_input"] : {};
    const target = ["command", "file_path", "notebook_path", "path", "url"]
      .map((key) => input[key])
      .find((value): value is string => typeof value === "string");
    return { tool: String(denial["tool_name"]), target };
  });
}

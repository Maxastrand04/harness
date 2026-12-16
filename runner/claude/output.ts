import type { HostProcess } from "../../host/host.ts";
import type { DeniedCall, StationReport } from "../runner.ts";

type Message = Record<string, unknown>;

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

/** Read a `claude` process to its end. */
export async function readSession(process: HostProcess): Promise<SessionOutput> {
  let sessionId: string | undefined;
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
    if (typeof message["session_id"] === "string") sessionId = message["session_id"];
    if (message["type"] === "system" && typeof message["cwd"] === "string") cwd = message["cwd"];
    if (message["type"] === "result") closing = message;
  }
  return { sessionId, cwd, closing, stray, lastLine, exit: await process.exited };
}

/** What Claude said about a session that did not end well. */
export function printedBy(output: SessionOutput): string {
  const { closing, stray, lastLine } = output;
  const said: string[] = [...stray];
  if (closing?.["is_error"] === true) {
    const errors = Array.isArray(closing["errors"]) ? closing["errors"].map(String) : [];
    if (errors.length > 0) said.push(...errors);
    else if (typeof closing["result"] === "string" && closing["result"] !== "") said.push(closing["result"]);
  }
  return said.length > 0 ? said.join("\n") : lastLine;
}

/** Whether the session ran to its end without an error. */
export function finished(output: SessionOutput): boolean {
  const { closing, exit } = output;
  return exit === 0 && closing?.["subtype"] === "success" && closing["is_error"] !== true;
}

/** The part of the report the model wrote, or `undefined` when it does not match `REPORT_SCHEMA`. */
export function answerIn(output: SessionOutput): Pick<StationReport, "result" | "reason" | "question"> | undefined {
  const answer = output.closing?.["structured_output"];
  if (!isObject(answer) || Object.keys(answer).length !== 3) return undefined;
  const { result, reason, question } = answer;
  if (result !== "pass" && result !== "fail" && result !== "halt") return undefined;
  if (typeof reason !== "string" || (question !== null && typeof question !== "string")) return undefined;
  return { result, reason, question: question ?? undefined };
}

/** Every call the session was refused, in the order asked, repeats included. */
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

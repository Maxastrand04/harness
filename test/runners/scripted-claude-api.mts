import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { REPORT_SCHEMA } from "../../runner/runner.ts";

type Json = Record<string, unknown>;

/** What the scripted model does on its turn: call a tool, or hand in the report. */
export type Turn =
  | { readonly tool: string; readonly input: Json }
  | { readonly report: { readonly result: string; readonly reason: string; readonly question: string | null } };

/** The part of a request the tests look at. */
export interface ModelRequest {
  readonly model: string;
  readonly system: unknown;
  readonly messages: unknown;
  readonly tools: readonly { readonly name: string; readonly input_schema?: { readonly properties?: Json } }[];
}

/** A running stand-in for the Claude API. */
export interface ScriptedApi {
  /** Where Claude Code has to send its requests. */
  readonly url: string;
  /** Every request for a turn, in the order they came. */
  readonly requests: readonly ModelRequest[];
  /** Stop the server. */
  close(): void;
}

/**
 * Start a local server that answers Claude Code as the Claude API would, with
 * turns fixed in advance. No model runs, so a test can only fail on what
 * Claude Code itself does.
 *
 * @param turns What the model does on each turn. A request past the last one is refused.
 * @returns The running server.
 */
export async function scriptedApi(turns: readonly Turn[]): Promise<ScriptedApi> {
  const requests: ModelRequest[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request.setEncoding("utf8")) text += chunk;
    const path = request.url?.split("?")[0];
    if (request.method !== "POST" || path !== "/v1/messages") return void response.writeHead(404).end("{}");
    const body = JSON.parse(text) as ModelRequest;
    const turn = turns[requests.length];
    requests.push(body);
    if (turn === undefined) return refuse(response, "The script has no more turns");
    if ("tool" in turn) return answer(response, body.model, turn.tool, turn.input);
    const reportTool = body.tools.find(takesReport);
    if (reportTool === undefined) return refuse(response, "No tool takes the report schema");
    answer(response, body.model, reportTool.name, turn.report);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Claude Code passes the report schema on as a tool, whose name is its own business. */
function takesReport(tool: ModelRequest["tools"][number]): boolean {
  const properties = Object.keys(tool.input_schema?.properties ?? {});
  return Object.keys(REPORT_SCHEMA.properties).every((name) => properties.includes(name));
}

/** Refuse with a status Claude Code does not retry, so the test fails at once and says why. */
function refuse(response: ServerResponse, message: string): void {
  const error = { type: "error", error: { type: "invalid_request_error", message } };
  response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify(error));
}

/** Stream one tool call, in the events the Messages API sends. */
function answer(response: ServerResponse, model: string, name: string, input: Json): void {
  const id = crypto.randomUUID();
  const message = { id: `msg_${id}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null };
  const events = [
    { type: "message_start", message: { ...message, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${id}`, name, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

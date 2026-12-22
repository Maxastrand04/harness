import { before, describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claudeRunner } from "../../runner/claude/claude.ts";
import { SessionFailedError } from "../../runner/errors/session-failed.ts";
import type { Runner, StationRequest } from "../../runner/runner.ts";
import { NodeHost } from "./node-host.mts";
import { scriptedApi } from "./scripted-claude-api.mts";
import type { ScriptedApi, Turn } from "./scripted-claude-api.mts";

// ---------------------------------------------------------------------------
// The real `claude` command, talking to a local server that plays the model
// from a script. These tests check what Claude Code accepts, enforces and
// prints, never what a model decides to do. `npm test` leaves them out
// (PCR-0003). Run them with `npm run check:runners`.
// ---------------------------------------------------------------------------

const MODEL = "claude-haiku-5-5";
const REQUEST: StationRequest = { prompt: "Follow the script.", model: MODEL, allow: [], commands: [], agentHooks: [] };
const PASS: Turn = { report: { result: "pass", reason: "scripted", question: null } };
const UNLISTED = "harness-unlisted-command --now";

interface Setup {
  readonly runner: Runner;
  readonly host: NodeHost;
  readonly api: ScriptedApi;
  /** The project folder, which holds one file, `keep.txt`. */
  readonly project: string;
}

/** The runner on real Claude Code, in a fresh folder with no user settings or login. */
async function setUp(t: TestContext, ...turns: Turn[]): Promise<Setup> {
  const folder = await mkdtemp(join(tmpdir(), "harness-runner-"));
  const [project, home] = [join(folder, "project"), join(folder, "home")];
  await Promise.all([mkdir(project), mkdir(home)]);
  await writeFile(join(project, "keep.txt"), "");
  const api = await scriptedApi(turns);
  const host = new NodeHost(project, home, {
    PATH: process.env["PATH"],
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ANTHROPIC_API_KEY: "not-a-real-key",
    ANTHROPIC_BASE_URL: api.url,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  });
  t.after(async () => {
    host.stopAll();
    api.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  });
  const runner = claudeRunner({ allow: [], deny: [], extraFolders: [], budget: 1 })(host);
  return { runner, host, api, project };
}

function bash(command: string): Turn {
  return { tool: "Bash", input: { command, description: "Scripted call" } };
}

/** The shell commands Claude Code itself says it refused. */
function refusedByClaude(host: NodeHost): string[] {
  const closing = host.printed.find((line) => line.startsWith("{") && JSON.parse(line).type === "result");
  assert.ok(closing, "Claude printed no closing message");
  return JSON.parse(closing).permission_denials.map((denial: { tool_input: { command: string } }) => denial.tool_input.command);
}

describe("the Claude runner on real Claude Code", () => {
  before(async () => {
    const host = new NodeHost(tmpdir(), tmpdir(), { PATH: process.env["PATH"] });
    const runner = claudeRunner({ allow: [], deny: [], extraFolders: [], budget: undefined })(host);
    assert.ok(await runner.installed(), "The claude command is missing or does not start");
  });

  test("returns a report with a session id", async (t) => {
    /** Claude Code takes every flag the runner passes, and its output still parses. */
    const { runner } = await setUp(t, PASS);
    const { sessionId, ...report } = await runner.run(REQUEST);
    assert.deepEqual(report, { result: "pass", reason: "scripted", question: undefined, denied: [] });
    assert.match(sessionId, /^[0-9a-f-]{36}$/);
  });

  test("applies the model, the tools, the prompt and the added instructions", async (t) => {
    /** A flag Claude Code accepts but ignores would leave its part out of the request. */
    const { runner, api } = await setUp(t, PASS);
    await runner.run(REQUEST);
    const [request] = api.requests;
    assert.ok(request);
    const tools = request.tools.map((tool) => tool.name);
    assert.equal(request.model, MODEL);
    assert.ok(tools.includes("Bash"));
    assert.ok(!tools.includes("WebFetch"), "WebFetch is on no allow rule, so --tools should leave it out");
    assert.ok(JSON.stringify(request.messages).includes(REQUEST.prompt));
    assert.ok(JSON.stringify(request.system).includes("What this session may and may not do."));
  });

  test("resumes a session by its id", async (t) => {
    /** The second session carries the first one's messages and keeps its id. */
    const { runner, api } = await setUp(t, PASS, PASS);
    const first = await runner.run(REQUEST);
    const second = await runner.resume({ ...REQUEST, prompt: "Go on.", sessionId: first.sessionId });
    assert.equal(second.result, "pass");
    assert.equal(second.sessionId, first.sessionId);
    const sent = JSON.stringify(api.requests[1]?.messages);
    assert.ok(sent.includes(REQUEST.prompt) && sent.includes("Go on."));
  });

  test("fails to resume a session Claude does not have", async (t) => {
    /** A halt here would ask the user for an answer nothing can resume. */
    const { runner } = await setUp(t);
    const sessionId = "00000000-0000-4000-8000-000000000000";
    await assert.rejects(runner.resume({ ...REQUEST, sessionId }), SessionFailedError);
  });

  test("runs a command the station allows", async (t) => {
    const { runner, host, project } = await setUp(t, bash("touch made.txt"), PASS);
    await runner.run({ ...REQUEST, commands: ["touch made.txt"] });
    assert.deepEqual(refusedByClaude(host), []);
    assert.ok(existsSync(join(project, "made.txt")));
  });

  test("refuses a command on the deny list, even one the station allows", async (t) => {
    /** The station's allow rule means only the deny rule can be what refuses it. */
    const { runner, host, project } = await setUp(t, bash("rm keep.txt"), PASS);
    const { denied } = await runner.run({ ...REQUEST, commands: ["rm keep.txt"] });
    assert.deepEqual(refusedByClaude(host), ["rm keep.txt"]);
    assert.ok(existsSync(join(project, "keep.txt")));
    assert.deepEqual(denied, []);
  });

  test("reports a command on no list as a denied call", async (t) => {
    const { runner } = await setUp(t, bash(UNLISTED), PASS);
    const { denied } = await runner.run(REQUEST);
    assert.deepEqual(denied, [{ tool: "Bash", target: UNLISTED }]);
  });
});

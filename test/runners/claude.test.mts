import { before, describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentHook } from "../../engine/machine.ts";
import { claudeRunner } from "../../runner/claude/claude.ts";
import { SessionDiedError } from "../../runner/errors/session-died.ts";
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
const REQUEST: StationRequest = { prompt: "Follow the script.", model: MODEL, allow: [], commands: [], agentHooks: [], onSession() {} };
const PASS: Turn = { report: { result: "pass", reason: "scripted", question: null } };
const UNLISTED = "harness-unlisted-command --now";

interface Setup {
  readonly runner: Runner;
  readonly host: NodeHost;
  readonly api: ScriptedApi;
  /** The project folder, which holds one file, `keep.txt`. */
  readonly project: string;
}

/** The runner on real Claude Code, in a fresh folder with no login and only `userSettings`. */
async function setUpWithSettings(t: TestContext, userSettings: object | undefined, ...turns: Turn[]): Promise<Setup> {
  const folder = await mkdtemp(join(tmpdir(), "harness-runner-"));
  const [project, home] = [join(folder, "project"), join(folder, "home")];
  await Promise.all([mkdir(project), mkdir(join(home, ".claude"), { recursive: true })]);
  await writeFile(join(project, "keep.txt"), "");
  if (userSettings !== undefined) {
    await writeFile(join(home, ".claude", "settings.json"), JSON.stringify(userSettings));
  }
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

/** The runner on real Claude Code, in a fresh folder with no user settings or login. */
function setUp(t: TestContext, ...turns: Turn[]): Promise<Setup> {
  return setUpWithSettings(t, undefined, ...turns);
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

  test("loads the called skill itself, even one the model may not start", async (t) => {
    /** The skill's text is in the first request, so no tool call of the model's put it there. */
    const { runner, api, project } = await setUp(t, PASS);
    const skill = join(project, ".claude", "skills", "user-only");
    await mkdir(skill, { recursive: true });
    const frontmatter = "---\nname: user-only\ndescription: Scripted skill.\ndisable-model-invocation: true\n---";
    await writeFile(join(skill, "SKILL.md"), `${frontmatter}\n\nThe marker is harness-skill-body.\n`);
    await runner.run({ ...REQUEST, prompt: `${runner.skillCall("user-only")}\nOption: orchestrated` });
    const sent = JSON.stringify(api.requests[0]?.messages);
    assert.ok(sent.includes("harness-skill-body"), sent);
    assert.ok(sent.includes("Option: orchestrated"), sent);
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

const TOUCH = "touch made.txt";
const MAKE = bash(TOUCH);
const BLOCKED = "that file is guarded";
const BLOCK_BASH: AgentHook = { event: "PreToolUse", matcher: "Bash", command: `echo '${BLOCKED}' >&2; exit 2` };
const UNPUSHED = "some work is not pushed";
/** Refuses to let the session end until `made.txt` is there. */
const NEEDS_FILE: AgentHook = { event: "Stop", command: `[ -f made.txt ] && exit 0; echo '${UNPUSHED}' >&2; exit 2` };

const report = (reason: string, result = "pass"): Turn => ({
  report: { result, reason, question: result === "halt" ? "Which?" : null },
});

/** A shell command that notes in the project's `log` that it ran, then does the rest. */
const logged = (name: string, rest = "exit 0"): string => `echo ${name} >> log; ${rest}`;

/** The names hooks noted in `log`, sorted, since hooks may run side by side. */
async function loggedNames(project: string): Promise<string[]> {
  const log = await readFile(join(project, "log"), "utf8").catch(() => "");
  return log.split("\n").filter((name) => name !== "").sort();
}

function hookRequest(...agentHooks: AgentHook[]): StationRequest {
  return { ...REQUEST, commands: [TOUCH], agentHooks };
}

describe("agent hooks during a Claude session", () => {
  test("an agent hook blocks a tool call before it runs", async (t) => {
    /** The call is on the allow list, so only the hook can stop it. */
    const { runner, project } = await setUp(t, MAKE, report("done"));
    await runner.run(hookRequest(BLOCK_BASH));
    assert.equal(existsSync(join(project, "made.txt")), false);
  });

  test("the session is told what the agent hook that blocked its call printed", async (t) => {
    /** The agent can then do what the hook asks for. */
    const { runner, api } = await setUp(t, MAKE, report("done"));
    await runner.run(hookRequest(BLOCK_BASH));
    assert.ok(JSON.stringify(api.requests[1]?.messages ?? "").includes(BLOCKED));
  });

  test("an agent hook runs only for the tools its matcher names", async (t) => {
    /** The session calls Bash and never Write. */
    const { runner, project } = await setUp(t, MAKE, report("done"));
    const onBash: AgentHook = { event: "PreToolUse", matcher: "Bash", command: logged("bash") };
    const onWrite: AgentHook = { event: "PreToolUse", matcher: "Write", command: logged("write") };
    await runner.run(hookRequest(onBash, onWrite));
    assert.deepEqual(await loggedNames(project), ["bash"]);
  });

  test("an agent hook on another event runs", async (t) => {
    /** A station can carry a hook for any event Claude Code has. */
    const { runner, project } = await setUp(t, report("done"));
    await runner.run(hookRequest({ event: "SessionStart", command: logged("started") }));
    assert.deepEqual(await loggedNames(project), ["started"]);
  });

  test("a resumed session runs its agent hooks", async (t) => {
    /** The first session has no hooks, so only the resumed one can block the call. */
    const { runner, project } = await setUp(t, report("first"), MAKE, report("second"));
    const { sessionId } = await runner.run(hookRequest());
    await runner.resume({ ...hookRequest(BLOCK_BASH), sessionId });
    assert.equal(existsSync(join(project, "made.txt")), false);
  });

  test("a station's agent hooks run beside the user's own Claude hooks", async (t) => {
    /** Neither set replaces the other. */
    const own = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: logged("user") }] }] } };
    const { runner, project } = await setUpWithSettings(t, own, report("done"));
    await runner.run(hookRequest({ event: "SessionStart", command: logged("station") }));
    assert.deepEqual(await loggedNames(project), ["station", "user"]);
  });
});

describe("agent hooks at the end of a Claude session", () => {
  test("a refused session keeps working, and its latest report counts", async (t) => {
    /** One call to the runner covers the refusal and the fix, so it is one station visit. */
    const { runner } = await setUp(t, report("too early"), MAKE, report("fixed"));
    const { reason } = await runner.run(hookRequest(NEEDS_FILE));
    assert.equal(reason, "fixed");
  });

  test("a refused session is told what the agent hook printed", async (t) => {
    /** The same session learns what is left to do. */
    const { runner, api } = await setUp(t, report("too early"), MAKE, report("fixed"));
    await runner.run(hookRequest(NEEDS_FILE));
    assert.ok(JSON.stringify(api.requests[1]?.messages ?? "").includes(UNPUSHED));
  });

  test("a refused report is not a denied call", async (t) => {
    /** No allow rule could have let the report through, so there is none to suggest. */
    const { runner } = await setUp(t, report("too early"), MAKE, report("fixed"));
    const { reason, denied } = await runner.run(hookRequest(NEEDS_FILE));
    assert.deepEqual({ reason, denied }, { reason: "fixed", denied: [] });
  });

  test("a station dies when its agent hook refuses every report", async (t) => {
    /** Claude Code gives up by itself, well before the script's twenty reports run out. */
    const { runner } = await setUp(t, ...Array.from({ length: 20 }, () => report("again")));
    await assert.rejects(runner.run(hookRequest(NEEDS_FILE)), SessionDiedError);
  });

  test("the death after too many refusals shows what the agent hook printed", async (t) => {
    /** The main agent can see what kept the station from ending. */
    const { runner } = await setUp(t, ...Array.from({ length: 20 }, () => report("again")));
    const error: unknown = await runner.run(hookRequest(NEEDS_FILE)).catch((caught: unknown) => caught);
    assert.ok(error instanceof SessionDiedError && new RegExp(UNPUSHED).test(error.printed));
  });

  test("every end-of-session agent hook of the station runs", async (t) => {
    /** One hook does not take another's place. */
    const { runner, project } = await setUp(t, report("done"));
    await runner.run(hookRequest({ event: "Stop", command: logged("one") }, { event: "Stop", command: logged("two") }));
    assert.deepEqual(await loggedNames(project), ["one", "two"]);
  });

  for (const result of ["pass", "fail", "halt"]) {
    test(`an end-of-session agent hook runs when the station reports ${result}`, async (t) => {
      /** The hook decides for itself which outcomes to let through. */
      const { runner, project } = await setUp(t, report("done", result));
      await runner.run(hookRequest({ event: "Stop", command: logged("end") }));
      assert.deepEqual(await loggedNames(project), ["end"]);
    });
  }
});

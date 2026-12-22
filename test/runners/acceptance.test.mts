import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentHook } from "../../engine/machine.ts";
import { claudeRunner } from "../../runner/claude/claude.ts";
import type { Runner, StationRequest } from "../../runner/runner.ts";
import { NodeHost } from "./node-host.mts";
import { scriptedApi } from "./scripted-claude-api.mts";
import type { ScriptedApi, Turn } from "./scripted-claude-api.mts";

// ---------------------------------------------------------------------------
// Acceptance tests for #22, agent hooks on the real `claude` command, with a
// local server playing the model from a script. The rest are in
// `test/acceptance.test.mts`. Run these with `npm run check:runners`.
// ---------------------------------------------------------------------------

/** The one command the model asks for. Every session may run it, so only a hook can block it. */
const TOUCH = "touch made.txt";
const MAKE: Turn = { tool: "Bash", input: { command: TOUCH, description: "Scripted call" } };

const report = (reason: string, result = "pass"): Turn => ({
  report: { result, reason, question: result === "halt" ? "Which?" : null },
});

/** The request of a session with these agent hooks. */
function request(...agentHooks: AgentHook[]): StationRequest {
  return { prompt: "Follow the script.", model: "claude-haiku-5-5", allow: [], commands: [TOUCH], agentHooks };
}

/** A shell command that notes in the project's `log` that it ran, then does the rest. */
const logged = (name: string, rest = "exit 0"): string => `echo ${name} >> log; ${rest}`;

const BLOCKED = "that file is guarded";
const BLOCK_BASH: AgentHook = { event: "PreToolUse", matcher: "Bash", command: `echo '${BLOCKED}' >&2; exit 2` };

const UNPUSHED = "some work is not pushed";
/** Refuses to let the session end until `made.txt` is there. */
const NEEDS_FILE: AgentHook = { event: "Stop", command: `[ -f made.txt ] && exit 0; echo '${UNPUSHED}' >&2; exit 2` };

interface Setup {
  readonly runner: Runner;
  readonly api: ScriptedApi;
  readonly project: string;
  /** The names the hooks noted in `log`, sorted, since hooks may run side by side. */
  ran(): Promise<string[]>;
}

/** The runner on real Claude Code, in a fresh folder with no login and only these user settings. */
async function setUp(t: TestContext, turns: Turn[], userSettings: object = {}): Promise<Setup> {
  const folder = await mkdtemp(join(tmpdir(), "harness-hooks-"));
  const [project, home] = [join(folder, "project"), join(folder, "home")];
  await Promise.all([mkdir(project), mkdir(join(home, ".claude"), { recursive: true })]);
  await writeFile(join(home, ".claude", "settings.json"), JSON.stringify(userSettings));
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
  return {
    runner: claudeRunner({ allow: [], deny: [], extraFolders: [], budget: 1 })(host),
    api,
    project,
    async ran() {
      const log = await readFile(join(project, "log"), "utf8").catch(() => "");
      return log.split("\n").filter((name) => name !== "").sort();
    },
  };
}

describe("agent hooks during a Claude session", () => {
  test("an agent hook blocks a tool call before it runs", async (t) => {
    /** The call is on the allow list, so only the hook can stop it. */
    const { runner, project } = await setUp(t, [MAKE, report("done")]);
    await runner.run(request(BLOCK_BASH));
    assert.equal(existsSync(join(project, "made.txt")), false);
  });

  test("the session is told what the agent hook that blocked its call printed", async (t) => {
    /** The agent can then do what the hook asks for. */
    const { runner, api } = await setUp(t, [MAKE, report("done")]);
    await runner.run(request(BLOCK_BASH));
    assert.ok(JSON.stringify(api.requests[1]?.messages ?? "").includes(BLOCKED));
  });

  test("an agent hook runs only for the tools its matcher names", async (t) => {
    /** The session calls Bash and never Write. */
    const { runner, ran } = await setUp(t, [MAKE, report("done")]);
    const onBash: AgentHook = { event: "PreToolUse", matcher: "Bash", command: logged("bash") };
    const onWrite: AgentHook = { event: "PreToolUse", matcher: "Write", command: logged("write") };
    await runner.run(request(onBash, onWrite));
    assert.deepEqual(await ran(), ["bash"]);
  });

  test("an agent hook on another event runs", async (t) => {
    /** A station can carry a hook for any event Claude Code has. */
    const { runner, ran } = await setUp(t, [report("done")]);
    await runner.run(request({ event: "SessionStart", command: logged("started") }));
    assert.deepEqual(await ran(), ["started"]);
  });

  test("a resumed session runs its agent hooks", async (t) => {
    /** The first session has no hooks, so only the resumed one can block the call. */
    const { runner, project } = await setUp(t, [report("first"), MAKE, report("second")]);
    const { sessionId } = await runner.run(request());
    await runner.resume({ ...request(BLOCK_BASH), sessionId });
    assert.equal(existsSync(join(project, "made.txt")), false);
  });

  test("a station's agent hooks run beside the user's own Claude hooks", async (t) => {
    /** Neither set replaces the other. */
    const own = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: logged("user") }] }] } };
    const { runner, ran } = await setUp(t, [report("done")], own);
    await runner.run(request({ event: "SessionStart", command: logged("station") }));
    assert.deepEqual(await ran(), ["station", "user"]);
  });
});

describe("agent hooks at the end of a Claude session", () => {
  test("a refused session keeps working, and its latest report counts", async (t) => {
    /** One call to the runner covers the refusal and the fix, so it is one station visit. */
    const { runner } = await setUp(t, [report("too early"), MAKE, report("fixed")]);
    const { reason } = await runner.run(request(NEEDS_FILE));
    assert.equal(reason, "fixed");
  });

  test("a refused session is told what the agent hook printed", async (t) => {
    /** The same session learns what is left to do. */
    const { runner, api } = await setUp(t, [report("too early"), MAKE, report("fixed")]);
    await runner.run(request(NEEDS_FILE));
    assert.ok(JSON.stringify(api.requests[1]?.messages ?? "").includes(UNPUSHED));
  });

  test("a refused report is not a denied call", async (t) => {
    /** No allow rule could have let the report through, so there is none to suggest. */
    const { runner } = await setUp(t, [report("too early"), MAKE, report("fixed")]);
    const { reason, denied } = await runner.run(request(NEEDS_FILE));
    assert.deepEqual({ reason, denied }, { reason: "fixed", denied: [] });
  });

  test("a station halts when its agent hook refuses every report", async (t) => {
    /** Claude Code gives up by itself, well before the script's twenty reports run out. */
    const { runner } = await setUp(t, Array.from({ length: 20 }, () => report("again")));
    const { result } = await runner.run(request(NEEDS_FILE));
    assert.equal(result, "halt");
  });

  test("the halt after too many refusals shows what the agent hook printed", async (t) => {
    /** The user can see what kept the station from ending. */
    const { runner } = await setUp(t, Array.from({ length: 20 }, () => report("again")));
    const { question } = await runner.run(request(NEEDS_FILE));
    assert.match(question ?? "", new RegExp(UNPUSHED));
  });

  test("every end-of-session agent hook of the station runs", async (t) => {
    /** One hook does not take another's place. */
    const { runner, ran } = await setUp(t, [report("done")]);
    await runner.run(request({ event: "Stop", command: logged("one") }, { event: "Stop", command: logged("two") }));
    assert.deepEqual(await ran(), ["one", "two"]);
  });

  for (const result of ["pass", "fail", "halt"]) {
    test(`an end-of-session agent hook runs when the station reports ${result}`, async (t) => {
      /** The hook decides for itself which outcomes to let through. */
      const { runner, ran } = await setUp(t, [report("done", result)]);
      await runner.run(request({ event: "Stop", command: logged("end") }));
      assert.deepEqual(await ran(), ["end"]);
    });
  }
});

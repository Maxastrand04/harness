import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import type { RunnerSettings } from "../engine/config.ts";
import type { AgentHook } from "../engine/machine.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { claudeRunner } from "../runner/claude/claude.ts";
import { SessionDiedError } from "../runner/errors/session-died.ts";
import { SessionFailedError } from "../runner/errors/session-failed.ts";
import { REPORT_SCHEMA } from "../runner/runner.ts";
import type { DeniedCall, Runner, StationReport } from "../runner/runner.ts";

// ---------------------------------------------------------------------------
// A fake host whose `claude` prints what real Claude Code 2.1.348 prints with
// `--output-format stream-json --verbose` (PCR-0003). State lives in values
// each test builds, never at module top level (PCR-0002).
// ---------------------------------------------------------------------------

const HOME = "/home/user";
const PROJECT = "/work/repo";
const SESSION = "0ea63afd-ede6-487f-b1d2-c303b1d2e7a4";

/** What one scripted process prints, and the code it exits with. `"open"` keeps it running. */
interface Script {
  readonly lines: readonly string[];
  readonly exit: number | "open";
}

/** Let everything that can move on without outside help do so. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await turn();
}

class FakeHost implements Host {
  readonly started: { readonly command: string; readonly args: readonly string[] }[] = [];
  readonly #scripts: Script[];

  constructor(...scripts: Script[]) {
    this.#scripts = scripts;
  }

  startProcess(command: string, args: readonly string[]): HostProcess {
    this.started.push({ command, args: [...args] });
    const script = this.#scripts.shift();
    if (script === undefined) throw new Error("the fake host ran out of scripted processes");
    const exited = script.exit === "open" ? new Promise<number>(() => {}) : Promise.resolve(script.exit);
    return {
      output: (async function* () {
        yield* script.lines;
        if (script.exit === "open") await exited;
      })(),
      exited,
      stop() {},
    };
  }

  async folderExists(): Promise<boolean> {
    return true;
  }

  async homeFolder(): Promise<string> {
    return HOME;
  }

  async saveSnapshot(): Promise<void> {}

  async loadSnapshot(): Promise<RunSnapshot | undefined> {
    return undefined;
  }

  async thisOwner(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async ownerPresence(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async becomeOwner(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return undefined;
  }

  async sendProgress(): Promise<void> {}

  async readTextFile(): Promise<string> {
    throw new Error("the fake host holds no files");
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }
}

type Json = Record<string, unknown>;

/** The message a session opens with, before the model does anything. */
function opening(sessionId: string = SESSION): string {
  return JSON.stringify({ type: "system", subtype: "init", cwd: PROJECT, session_id: sessionId });
}

/** The message a session closes with. */
function closing(fields: Json, sessionId: string = SESSION): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    api_error_status: null,
    session_id: sessionId,
    permission_denials: [],
    result: "",
    ...fields,
  });
}

const PASS: Json = { result: "pass", reason: "all green", question: null };

/** A session that ends normally with a structured final message. */
function session(answer: Json = PASS, fields: Json = {}, sessionId: string = SESSION): Script {
  const last = closing({ result: JSON.stringify(answer), structured_output: answer, ...fields }, sessionId);
  return { lines: [opening(sessionId), last], exit: 0 };
}

/** A session that was refused these calls and then passed. */
function refused(...calls: [tool: string, input: Json][]): Script {
  const denials = calls.map(([tool_name, tool_input], n) => ({ tool_name, tool_use_id: `toolu_${n}`, tool_input }));
  return session(PASS, { permission_denials: denials });
}

const BUDGET_LINE = "Reached maximum budget ($5)";

function budgetSpent(fields: Json = {}): Script {
  const last = closing({ subtype: "error_max_budget_usd", is_error: true, errors: [BUDGET_LINE], ...fields });
  return { lines: [opening(), last], exit: 1 };
}

const MODEL_LINE = "There's an issue with the selected model (no-such-model). It may not exist.";

function modelRejected(): Script {
  const last = closing({ is_error: true, api_error_status: 404, result: MODEL_LINE });
  return { lines: [opening(), last], exit: 1 };
}

const CRASH_LINE = "FATAL ERROR: out of memory";
const crashMidway = (): Script => ({ lines: [opening(), CRASH_LINE], exit: 134 });
const crashAtStart = (): Script => ({ lines: [CRASH_LINE], exit: 134 });
const commandMissing = (): Script => ({ lines: [], exit: 127 });

function settings(changes: Partial<RunnerSettings> = {}): RunnerSettings {
  return { allow: [], deny: [], extraFolders: [], budget: undefined, ...changes };
}

function runnerOn(host: FakeHost, changes: Partial<RunnerSettings> = {}): Runner {
  return claudeRunner(settings(changes))(host);
}

/** Run one station on a scripted session and give back its report. */
function report(script: Script, changes: Partial<RunnerSettings> = {}, allow: string[] = []): Promise<StationReport> {
  return runnerOn(new FakeHost(script), changes).run({ prompt: "Do it.", model: "sonnet", allow, commands: [], agentHooks: [], onSession() {} });
}

async function denied(script: Script, changes: Partial<RunnerSettings> = {}, allow: string[] = []): Promise<readonly DeniedCall[]> {
  return (await report(script, changes, allow)).denied;
}

/** Run one station and give back the arguments Claude was started with. */
async function startArgs(
  changes: Partial<RunnerSettings> = {},
  allow: string[] = [],
  commands: string[] = [],
  agentHooks: AgentHook[] = [],
): Promise<readonly string[]> {
  const host = new FakeHost(session());
  await runnerOn(host, changes).run({ prompt: "Do it.", model: "sonnet", allow, commands, agentHooks, onSession() {} });
  return host.started[0]?.args ?? [];
}

/** Resume one session and give back the arguments Claude was started with. */
async function resumeArgs(
  changes: Partial<RunnerSettings> = {},
  allow: string[] = [],
  commands: string[] = [],
  agentHooks: AgentHook[] = [],
): Promise<readonly string[]> {
  const host = new FakeHost(session());
  await runnerOn(host, changes).resume({ sessionId: SESSION, prompt: "Use Postgres.", model: "sonnet", allow, commands, agentHooks, onSession() {} });
  return host.started[0]?.args ?? [];
}

/** Every value given to a flag, across each time it appears, up to the next flag. */
function valuesOf(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  let reading = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg.startsWith("-")) reading = arg === flag;
    else if (reading) values.push(arg);
  }
  return values;
}

const toolsOf = (args: readonly string[]): string[] => valuesOf(args, "--tools").flatMap((value) => value.split(","));
const guidanceOf = (args: readonly string[]): string => valuesOf(args, "--append-system-prompt").join("\n");

/** Check that a station failed for good, and give back the error. */
async function failure(outcome: Promise<StationReport>): Promise<SessionFailedError> {
  const error: unknown = await outcome.then(
    () => assert.fail("expected the session to fail"),
    (caught: unknown) => caught,
  );
  if (!(error instanceof SessionFailedError)) throw error;
  return error;
}

/** Check that a session died before reporting, and give back the error. */
async function death(outcome: Promise<StationReport>): Promise<SessionDiedError> {
  const error: unknown = await outcome.then(
    () => assert.fail("expected the session to die"),
    (caught: unknown) => caught,
  );
  if (!(error instanceof SessionDiedError)) throw error;
  return error;
}

describe("starting a Claude session", () => {
  test("starts the claude command", async () => {
    /** A station runs in Claude Code. */
    const host = new FakeHost(session());
    await runnerOn(host).run({ prompt: "Do it.", model: "sonnet", allow: [], commands: [], agentHooks: [], onSession() {} });
    assert.deepEqual(host.started.map((process) => process.command), ["claude"]);
  });

  test("starts it headless", async () => {
    /** The session prints its result and exits instead of opening a chat. */
    const args = await startArgs();
    assert.ok(args.includes("-p") || args.includes("--print"));
  });

  test("gives it the station's prompt as the last argument", async () => {
    /** The prompt reaches Claude whole, and no list flag swallows it. */
    assert.deepEqual((await startArgs()).slice(-2), ["--", "Do it."]);
  });

  test("gives it the station's model", async () => {
    /** The session runs on the model the station names. */
    assert.deepEqual(valuesOf(await startArgs(), "--model"), ["sonnet"]);
  });

  test("gives it the configured budget", async () => {
    /** The session may spend what the runner's settings allow. */
    assert.deepEqual(valuesOf(await startArgs({ budget: 5 }), "--max-budget-usd"), ["5"]);
  });

  test("sets no budget when the config sets none", async () => {
    /** Without a budget the session has no spending limit. */
    assert.ok(!(await startArgs()).includes("--max-budget-usd"));
  });

  test("ignores every configured MCP server", async () => {
    /** The session loads no MCP server from the user's or the project's settings. */
    assert.ok((await startArgs()).includes("--strict-mcp-config"));
  });

  test("names no MCP server of its own", async () => {
    /** The runner adds no MCP server to the session. */
    assert.ok(!(await startArgs()).includes("--mcp-config"));
  });

  test("refuses whatever no rule allows", async () => {
    /** A default permission mode in the user's own settings cannot approve a call neither list covers. */
    assert.deepEqual(valuesOf(await startArgs(), "--permission-mode"), ["dontAsk"]);
  });

  test("hands it the report schema", async () => {
    /** Claude's final message has to match the report schema. */
    const [schema = "null"] = valuesOf(await startArgs(), "--json-schema");
    assert.deepEqual(JSON.parse(schema), REPORT_SCHEMA);
  });
});

describe("the tools a session starts with", () => {
  test("hold each tool the base allow list names", async () => {
    /** Every tool a base rule allows is there to use. */
    const tools = new Set(toolsOf(await startArgs()));
    assert.deepEqual(tools, new Set(["Skill", "Agent", "Read", "Glob", "Grep", "Edit", "Write", "Bash"]));
  });

  test("hold a tool the config allows", async () => {
    /** Allowing a tool in the config also makes it available. */
    assert.ok(toolsOf(await startArgs({ allow: ["WebFetch(domain:example.com)"] })).includes("WebFetch"));
  });

  test("hold a tool the station allows", async () => {
    /** Allowing a tool for a station also makes it available. */
    assert.ok(toolsOf(await startArgs({}, ["WebSearch"])).includes("WebSearch"));
  });
});

describe("the extra folders of a session", () => {
  test("hold the base folders, the home folder filled in", async () => {
    /** A session may read the installed skills and the scratch folder. */
    const folders = valuesOf(await startArgs(), "--add-dir");
    assert.deepEqual(folders, ["/home/user/.claude/skills", "/tmp"]);
  });

  test("hold a folder the config adds", async () => {
    /** A session may read the folders the user lists. */
    assert.ok(valuesOf(await startArgs({ extraFolders: ["/srv/docs"] }), "--add-dir").includes("/srv/docs"));
  });

  test("fill in the home folder of a folder the config adds", async () => {
    /** A configured folder that starts with ~ reaches Claude as an absolute path. */
    assert.ok(valuesOf(await startArgs({ extraFolders: ["~/notes"] }), "--add-dir").includes("/home/user/notes"));
  });
});

describe("the allow list of a session", () => {
  test("holds the base rules", async () => {
    /** A session may run what the base list allows with nothing configured. */
    assert.ok(valuesOf(await startArgs(), "--allowedTools").includes("Bash(git commit:*)"));
  });

  test("holds the config's rules", async () => {
    /** The user's config adds to the allow list. */
    assert.ok(valuesOf(await startArgs({ allow: ["Bash(just:*)"] }), "--allowedTools").includes("Bash(just:*)"));
  });

  test("holds the station's rules", async () => {
    /** A station's extra allowed tools are added to the allow list. */
    assert.ok(valuesOf(await startArgs({}, ["Bash(just:*)"]), "--allowedTools").includes("Bash(just:*)"));
  });

  test("gets a rule for each command in a new session", async () => {
    /** The session can rerun what its station is judged by. */
    const args = await startArgs({}, [], ["just lint"]);
    assert.ok(valuesOf(args, "--allowedTools").includes("Bash(just lint)"));
  });

  test("gets a rule for each command in a resumed session", async () => {
    /** A resumed session can rerun them too. */
    const args = await resumeArgs({}, [], ["just lint"]);
    assert.ok(valuesOf(args, "--allowedTools").includes("Bash(just lint)"));
  });

  test("gets one rule per part of a joined command, since Claude checks each part", async () => {
    /** A rule for the whole chain would cover none of it. */
    const rules = valuesOf(await startArgs({}, [], ["just build && just lint"]), "--allowedTools");
    assert.deepEqual(["Bash(just build)", "Bash(just lint)"].filter((rule) => !rules.includes(rule)), []);
  });

  test("keeps an input redirection with <& together in one rule", async () => {
    const rules = valuesOf(await startArgs({}, [], ["cat 0<&3"]), "--allowedTools");
    assert.ok(rules.includes("Bash(cat 0<&3)"));
  });

  test("leaves out gh api by default", async () => {
    /** Base rules stay generic (ADR-0002) and cannot merge or close via the API (ADR-0019). */
    const allowed = valuesOf(await startArgs(), "--allowedTools");
    assert.ok(!allowed.some((rule) => rule.startsWith("Bash(gh api")));
  });
});

describe("the deny list of a session", () => {
  test("holds the base rules", async () => {
    /** Secret locations are off limits with nothing configured. */
    assert.ok(valuesOf(await startArgs(), "--disallowedTools").includes("Read(~/.ssh/**)"));
  });

  test("holds the config's rules", async () => {
    /** The user's config adds to the deny list, so it can take back what the base allows. */
    const args = await startArgs({ deny: ["Read(~/.claude/skills/**)"] });
    assert.ok(valuesOf(args, "--disallowedTools").includes("Read(~/.claude/skills/**)"));
  });

  test("loses a base rule the config allows in the same words", async () => {
    /** A config allow rule spelled exactly like a base deny rule drops that deny rule. */
    const args = await startArgs({ allow: ["Bash(rm:*)"] });
    assert.ok(!valuesOf(args, "--disallowedTools").includes("Bash(rm:*)"));
  });

  test("keeps a base rule the config only allows more broadly", async () => {
    /** Allowing every push does not quietly allow a force push. */
    const args = await startArgs({ allow: ["Bash(git push:*)"] });
    assert.ok(valuesOf(args, "--disallowedTools").includes("Bash(git push --force:*)"));
  });

  test("keeps a base rule the station allows in the same words", async () => {
    /** A station never removes a deny rule. */
    const args = await startArgs({}, ["Bash(rm:*)"]);
    assert.ok(valuesOf(args, "--disallowedTools").includes("Bash(rm:*)"));
  });

  test("keeps a rule the config both allows and denies", async () => {
    /** The config's own deny rule stands, whatever the config allows. */
    const args = await startArgs({ allow: ["Bash(rm:*)"], deny: ["Bash(rm:*)"] });
    assert.ok(valuesOf(args, "--disallowedTools").includes("Bash(rm:*)"));
  });
});

describe("the guidance a session gets", () => {
  test("names a command the base list allows", async () => {
    /** The session is told what it may run. */
    assert.match(guidanceOf(await startArgs()), /git status/);
  });

  test("names a command the config allows", async () => {
    /** The guidance covers the user's own allow rules. */
    assert.match(guidanceOf(await startArgs({ allow: ["Bash(just lint:*)"] })), /just lint/);
  });

  test("names a command the station allows", async () => {
    /** The guidance covers the station's extra tools. */
    assert.match(guidanceOf(await startArgs({}, ["Bash(just lint:*)"])), /just lint/);
  });

  test("names a location the base list denies", async () => {
    /** The session is told what it may not touch. */
    assert.match(guidanceOf(await startArgs()), /~\/\.ssh/);
  });

  test("names a command the config denies", async () => {
    /** The guidance covers the user's own deny rules. */
    assert.match(guidanceOf(await startArgs({ deny: ["Bash(terraform apply:*)"] })), /terraform apply/);
  });

  test("names an extra folder the config adds", async () => {
    /** The session is told which folders outside the project it may read. */
    assert.match(guidanceOf(await startArgs({ extraFolders: ["/srv/docs"] })), /\/srv\/docs/);
  });

  test("says to run a skill's scripts through the skills path", async () => {
    /** A script called through the folder a link points to is covered by no rule. */
    const lines = guidanceOf(await startArgs()).split("\n");
    assert.ok(lines.some((line) => /script/i.test(line) && line.includes("~/.claude/skills")));
  });
});

describe("the report of a session", () => {
  test("holds the result", async () => {
    /** The station's outcome is the one the session gave. */
    assert.equal((await report(session({ ...PASS, result: "fail" }))).result, "fail");
  });

  test("holds the reason", async () => {
    /** The station's reason is the one the session gave. */
    assert.equal((await report(session())).reason, "all green");
  });

  test("holds the question of a halt", async () => {
    /** What the session asks reaches the user in its own words. */
    const halt = { result: "halt", reason: "two readings", question: "Which database?" };
    assert.equal((await report(session(halt))).question, "Which database?");
  });

  test("has no question when the session asks none", async () => {
    /** A null question in the final message is no question. */
    assert.equal((await report(session())).question, undefined);
  });

  test("holds the session id", async () => {
    /** The engine can resume the session later. */
    assert.equal((await report(session())).sessionId, SESSION);
  });

  test("survives a stray line in the output", async () => {
    /** A warning Claude prints beside its messages does not spoil the report. */
    const { lines, exit } = session();
    assert.equal((await report({ lines: ["[warn] slow disk", ...lines], exit })).result, "pass");
  });
});

describe("the denied calls of a report", () => {
  const CURL = { command: "curl https://example.com" };

  test("are empty when the session was refused nothing", async () => {
    /** A clean session reports no denied call. */
    assert.deepEqual(await denied(session()), []);
  });

  test("name the command of a shell call no rule covers", async () => {
    /** The user sees which command to write a rule for. */
    assert.deepEqual(await denied(refused(["Bash", CURL])), [{ tool: "Bash", target: CURL.command }]);
  });

  test("name the path of a file call no rule covers", async () => {
    /** The user sees which file the session wanted. */
    const call = { file_path: "/etc/hosts", old_string: "a", new_string: "b" };
    assert.deepEqual(await denied(refused(["Edit", call])), [{ tool: "Edit", target: "/etc/hosts" }]);
  });

  test("name the URL of a web call no rule covers", async () => {
    /** The user sees which page the session wanted. */
    const call = { url: "https://example.com", prompt: "read it" };
    assert.deepEqual(await denied(refused(["WebFetch", call])), [{ tool: "WebFetch", target: "https://example.com" }]);
  });

  test("have no target when the call names none", async () => {
    /** A call without a command, path or URL is listed by its tool alone. */
    assert.deepEqual(await denied(refused(["CronList", {}])), [{ tool: "CronList", target: undefined }]);
  });

  test("keep the order first asked", async () => {
    /** The list reads in the order the session went. */
    const script = refused(["WebFetch", { url: "https://b.example" }], ["Bash", CURL]);
    assert.deepEqual((await denied(script)).map((call) => call.tool), ["WebFetch", "Bash"]);
  });

  test("list a repeated call once", async () => {
    /** A call the session asked for twice is one denied call. */
    assert.equal((await denied(refused(["Bash", CURL], ["Bash", CURL]))).length, 1);
  });

  test("leave out a command a base deny rule covers", async () => {
    /** A deny rule already says no, so there is nothing for the user to decide. */
    assert.deepEqual(await denied(refused(["Bash", { command: "rm old.ts" }])), []);
  });

  test("leave out a force push whose flag comes last", async () => {
    /** A deny rule with a wildcard in the middle covers the calls it matches. */
    assert.deepEqual(await denied(refused(["Bash", { command: "git push origin main --force" }])), []);
  });

  test("leave out a refspec force push", async () => {
    /** A leading + on a refspec forces that branch (ADR-0018). */
    assert.deepEqual(await denied(refused(["Bash", { command: "git push origin +main" }])), []);
  });

  test("leave out a refspec remote delete", async () => {
    /** A leading : on a refspec deletes the remote branch (ADR-0018). */
    assert.deepEqual(await denied(refused(["Bash", { command: "git push origin :old-branch" }])), []);
  });

  test("leave out a short-flag remote delete", async () => {
    /** -d deletes a remote branch just like --delete (ADR-0018). */
    assert.deepEqual(await denied(refused(["Bash", { command: "git push origin -d old-branch" }])), []);
  });

  test("leave out a mirror or prune push", async () => {
    /** --mirror and --prune can delete or overwrite remote refs (ADR-0018). */
    const script = refused(
      ["Bash", { command: "git push --mirror origin" }],
      ["Bash", { command: "git push origin --prune" }],
    );
    assert.deepEqual(await denied(script), []);
  });

  test("leave out a no-index git diff", async () => {
    /** git diff --no-index can read files outside git, including secrets. */
    assert.deepEqual(
      await denied(refused(["Bash", { command: "git diff --no-index /dev/null ~/.ssh/id_ed25519" }])),
      [],
    );
  });

  test("leave out a command a config deny rule covers", async () => {
    /** The user's own deny rules count as covering a call. */
    assert.deepEqual(await denied(refused(["Bash", CURL]), { deny: ["Bash(curl:*)"] }), []);
  });

  test("leave out a command a station's allow rule covers", async () => {
    /** The station's extra tools count as covering a call. */
    assert.deepEqual(await denied(refused(["Bash", CURL]), {}, ["Bash(curl:*)"]), []);
  });

  test("leave out every call to a tool a rule names whole", async () => {
    /** A rule with no brackets covers whatever the tool is pointed at. */
    const script = refused(["WebFetch", { url: "https://example.com" }]);
    assert.deepEqual(await denied(script, { deny: ["WebFetch"] }), []);
  });

  test("list a command that only starts with the same letters as a rule", async () => {
    /** A rule for `rm` does not cover `rmdir`. */
    assert.deepEqual(await denied(refused(["Bash", { command: "rmdir old" }])), [{ tool: "Bash", target: "rmdir old" }]);
  });

  test("list a chained command when one part has no rule", async () => {
    /** A covered command does not hide an uncovered one chained after it. */
    const command = "git status && curl https://example.com";
    assert.deepEqual(await denied(refused(["Bash", { command }])), [{ tool: "Bash", target: command }]);
  });

  test("leave out a chained command when every part has a rule", async () => {
    /** A chain of covered commands is covered. */
    assert.deepEqual(await denied(refused(["Bash", { command: "git status; rm old.ts" }])), []);
  });

  test("take a separator inside quotes as text", async () => {
    /** Quoted text is not a second command. */
    assert.deepEqual(await denied(refused(["Bash", { command: 'git commit -m "a; b"' }])), []);
  });

  test("leave out a secret file in the project", async () => {
    /** A rule for a project path covers the absolute path Claude reports. */
    assert.deepEqual(await denied(refused(["Read", { file_path: `${PROJECT}/api/.env` }])), []);
  });

  test("leave out a secret file in the home folder", async () => {
    /** A rule that starts with ~ covers the absolute path Claude reports. */
    assert.deepEqual(await denied(refused(["Read", { file_path: `${HOME}/.ssh/id_ed25519` }])), []);
  });

  test("leave out a file under an absolute rule", async () => {
    /** A rule that starts with // covers the absolute path after it. */
    assert.deepEqual(await denied(refused(["Write", { file_path: "/tmp/body.md", content: "" }])), []);
  });

  test("list a file whose folder only starts with the same letters as the project", async () => {
    /** A rule for the project does not cover a folder beside it. */
    const path = `${PROJECT}-old/a.ts`;
    assert.deepEqual(await denied(refused(["Write", { file_path: path, content: "" }])), [{ tool: "Write", target: path }]);
  });

  test("name the path of a notebook call", async () => {
    /** A notebook tool names its file in a key of its own. */
    const call = { notebook_path: "/etc/a.ipynb" };
    assert.deepEqual(await denied(refused(["NotebookEdit", call])), [{ tool: "NotebookEdit", target: "/etc/a.ipynb" }]);
  });

  test("name the folder of a search call", async () => {
    /** A search tool names where it looked as a path. */
    const call = { pattern: "root", path: "/etc" };
    assert.deepEqual(await denied(refused(["Grep", call])), [{ tool: "Grep", target: "/etc" }]);
  });

  test("list a shell call that names no command under a rule with a pattern", async () => {
    /** A narrowed rule cannot cover a call with nothing to match. */
    assert.deepEqual(await denied(refused(["Bash", {}])), [{ tool: "Bash", target: undefined }]);
  });

  test("leave out a file named relative to the project", async () => {
    /** A relative path is read from the folder the session worked in. */
    assert.deepEqual(await denied(refused(["Read", { file_path: "src/a.ts" }])), []);
  });

  test("list a path that leaves the project through a parent folder", async () => {
    /** A path cannot pass for one inside a folder it leaves. */
    const path = `${PROJECT}/../other/a.ts`;
    assert.deepEqual(await denied(refused(["Read", { file_path: path }])), [{ tool: "Read", target: path }]);
  });

  test("list a file deeper than a single star reaches", async () => {
    /** One star in a path rule stays within one folder. */
    const script = refused(["Write", { file_path: "/srv/a/b.ts" }]);
    assert.equal((await denied(script, { allow: ["Write(//srv/*)"] })).length, 1);
  });

  test("leave out a page on a domain a rule names", async () => {
    /** A domain rule covers every page of that host. */
    const script = refused(["WebFetch", { url: "https://example.com/docs" }]);
    assert.deepEqual(await denied(script, { allow: ["WebFetch(domain:example.com)"] }), []);
  });

  test("list a page on another domain than a rule names", async () => {
    /** A domain rule covers no other host. */
    const script = refused(["WebFetch", { url: "https://other.example/example.com" }]);
    assert.equal((await denied(script, { allow: ["WebFetch(domain:example.com)"] })).length, 1);
  });

  test("leave out a page a wildcard rule matches", async () => {
    /** A star in the rule of any other tool stands for any text. */
    const script = refused(["WebFetch", { url: "https://example.com/a/b" }]);
    assert.deepEqual(await denied(script, { allow: ["WebFetch(https://example.com/*)"] }), []);
  });

  test("leave out a command that redirects its errors", async () => {
    /** The `&` of a redirection does not start a second command. */
    assert.deepEqual(await denied(refused(["Bash", { command: "git status 2>&1" }])), []);
  });

  test("take an escaped separator as text", async () => {
    /** An escaped character does not start a second command. */
    assert.deepEqual(await denied(refused(["Bash", { command: "git log --grep=a\\;b" }])), []);
  });

  test("list a pipe into a command no rule covers", async () => {
    /** A pipe starts a second command. */
    const command = "git status | curl example.com";
    assert.deepEqual(await denied(refused(["Bash", { command }])), [{ tool: "Bash", target: command }]);
  });

  test("list a command run beside a background one when no rule covers it", async () => {
    /** A single `&` starts a second command. */
    const command = "git status & curl example.com";
    assert.deepEqual(await denied(refused(["Bash", { command }])), [{ tool: "Bash", target: command }]);
  });

  test("leave out a refused StructuredOutput call", async () => {
    /** A report refused by a Stop hook is not a denied call. */
    assert.deepEqual(await denied(refused(["StructuredOutput", { result: "pass" }])), []);
  });
});

describe("resuming a Claude session", () => {
  test("continues the session by its id", async () => {
    /** Claude gets the id the earlier report gave. */
    assert.deepEqual(valuesOf(await resumeArgs(), "--resume"), [SESSION]);
  });

  test("sends the new prompt", async () => {
    /** The user's answer reaches the session. */
    assert.deepEqual((await resumeArgs()).slice(-2), ["--", "Use Postgres."]);
  });

  test("keeps every setting the first run had", async () => {
    /** A resumed session gets the same model, budget, tools, folders, lists, guidance and schema. */
    const changes = { allow: ["Bash(just:*)"], deny: ["WebFetch"], extraFolders: ["/srv/docs"], budget: 5 };
    const flags = [
      "--model", "--max-budget-usd", "--tools", "--add-dir", "--allowedTools", "--disallowedTools",
      "--append-system-prompt", "--json-schema", "--permission-mode",
    ];
    const first = await startArgs(changes, ["WebSearch"]);
    const second = await resumeArgs(changes, ["WebSearch"]);
    assert.deepEqual(flags.map((flag) => valuesOf(second, flag)), flags.map((flag) => valuesOf(first, flag)));
  });

  test("still ignores every configured MCP server", async () => {
    /** A resumed session loads no MCP server either. */
    assert.ok((await resumeArgs()).includes("--strict-mcp-config"));
  });

  test("returns the resumed session's report", async () => {
    /** The engine gets the outcome the session reached after the answer. */
    const runner = runnerOn(new FakeHost(session({ ...PASS, reason: "used Postgres" })));
    const resumed = await runner.resume({ sessionId: SESSION, prompt: "Use Postgres.", model: "sonnet", allow: [], commands: [], agentHooks: [], onSession() {} });
    assert.equal(resumed.reason, "used Postgres");
  });

  test("fails when Claude does not know the session", async () => {
    /** An unknown or pruned id fails the resume with Claude's own words. */
    const line = `No conversation found with session ID: ${SESSION}`;
    const last = closing({
      subtype: "error_during_execution",
      is_error: true,
      errors: [line],
      startup_failure_reason: "resume_target_not_found",
    });
    const runner = runnerOn(new FakeHost({ lines: [line, last], exit: 1 }));
    const error = await failure(runner.resume({ sessionId: SESSION, prompt: "Go on.", model: "sonnet", allow: [], commands: [], agentHooks: [], onSession() {} }));
    assert.equal(error.printed, line);
  });

  test("fails when Claude starts a different session", async () => {
    /** A fresh session's report never stands in for the one asked for (ADR-0013). */
    const runner = runnerOn(new FakeHost(session(PASS, {}, "11111111-1111-4111-8111-111111111111")));
    await failure(runner.resume({ sessionId: SESSION, prompt: "Go on.", model: "sonnet", allow: [], commands: [], agentHooks: [], onSession() {} }));
  });
});

describe("a model Claude rejects", () => {
  test("fails the session, naming the model", async () => {
    /** The user learns which model to fix in the config. */
    const runner = runnerOn(new FakeHost(modelRejected()));
    const error = await failure(runner.run({ prompt: "Do it.", model: "no-such-model", allow: [], commands: [], agentHooks: [], onSession() {} }));
    assert.match(error.message, /no-such-model/);
  });

  test("carries what Claude printed", async () => {
    /** The user sees Claude's own explanation. */
    assert.equal((await failure(report(modelRejected()))).printed, MODEL_LINE);
  });
});

describe("a session that crashes", () => {
  test("dies when Claude had given its session id", async () => {
    /** A retry can resume the session from where it was. */
    await death(report(crashMidway()));
  });

  test("carries what it printed", async () => {
    /** The main agent sees why the session died. */
    assert.equal((await death(report(crashMidway()))).printed, CRASH_LINE);
  });

  test("keeps its session id", async () => {
    /** A retry can resume the crashed session. */
    assert.equal((await death(report(crashMidway()))).sessionId, SESSION);
  });

  test("reports no denied calls when it crashed before closing", async () => {
    /** Denied calls come from the closing report, which a crashed session never wrote. */
    assert.deepEqual((await death(report(crashMidway()))).denied, []);
  });

  test("dies when a resumed session crashes", async () => {
    /** A resumed session that dies can be resumed once more. */
    const resumed = runnerOn(new FakeHost(crashMidway())).resume({
      sessionId: SESSION,
      prompt: "Go on.",
      model: "sonnet",
      allow: [],
      commands: [],
      agentHooks: [],
      onSession() {},
    });
    assert.equal((await death(resumed)).sessionId, SESSION);
  });

  test("fails for good when Claude gave no session id", async () => {
    /** Without a session there is nothing to resume, and the error carries what was printed. */
    assert.equal((await failure(report(crashAtStart()))).printed, CRASH_LINE);
  });

  test("fails for good when the claude command is missing", async () => {
    /** A station cannot start without Claude Code. */
    await failure(report(commandMissing()));
  });

  test("says the claude command is missing", async () => {
    /** The user learns what to install, even with nothing printed. */
    assert.equal((await failure(report(commandMissing()))).message, "The claude command is missing");
  });

  test("dies on a nonzero exit even with a valid report", async () => {
    /** A session that crashed does not pass. */
    const { lines } = session();
    await death(report({ lines, exit: 1 }));
  });
});

describe("a session that reaches its budget", () => {
  test("dies", async () => {
    /** A spent budget pauses the run so the session can resume with a fresh budget. */
    await death(report(budgetSpent()));
  });

  test("carries what Claude printed", async () => {
    /** The main agent learns that the budget is what stopped it. */
    assert.ok((await death(report(budgetSpent()))).printed.includes(BUDGET_LINE));
  });

  test("keeps its session id", async () => {
    /** A retry can resume the session. */
    assert.equal((await death(report(budgetSpent()))).sessionId, SESSION);
  });

  test("still lists its denied calls", async () => {
    /** Calls refused before the budget ran out are not lost. */
    const permission_denials = [{ tool_name: "Bash", tool_use_id: "toolu_0", tool_input: { command: "curl a.example" } }];
    assert.deepEqual((await death(report(budgetSpent({ permission_denials })))).denied, [
      { tool: "Bash", target: "curl a.example" },
    ]);
  });
});

describe("a final message that does not match the report schema", () => {
  test("dies when it has no structured answer", async () => {
    /** Plain text in place of a report never passes a station. */
    const script = { lines: [opening(), closing({ result: "I am done." })], exit: 0 };
    await death(report(script));
  });

  test("dies when its result is not an outcome", async () => {
    /** Only pass, fail and halt are outcomes (ADR-0005). */
    await death(report(session({ ...PASS, result: "done" })));
  });

  test("dies when it gives no reason", async () => {
    /** A report without a reason is incomplete. */
    await death(report(session({ result: "pass", question: null })));
  });

  test("keeps its session id", async () => {
    /** A retry can resume the session and have it report again. */
    assert.equal((await death(report(session({ ...PASS, result: "done" })))).sessionId, SESSION);
  });

  test("dies when it has an extra field", async () => {
    /** The schema allows no other field. */
    await death(report(session({ ...PASS, note: "extra" })));
  });

  test("dies when its reason is not text", async () => {
    /** The reason has to be a string. */
    await death(report(session({ ...PASS, reason: 3 })));
  });

  test("dies when its question is neither text nor null", async () => {
    /** The question has to be a string or null. */
    await death(report(session({ ...PASS, question: 3 })));
  });

  test("shows the last line printed when Claude named no error", async () => {
    /** The main agent still sees what the session said last. */
    const last = closing({ result: "I am done." });
    const { printed } = await death(report({ lines: [opening(), last], exit: 0 }));
    assert.ok(printed.includes(last));
  });
});

describe("checking whether Claude is installed", () => {
  test("says no when the claude command is missing", async () => {
    /** The config loader can refuse the station before a run starts (ADR-0016). */
    assert.equal(await runnerOn(new FakeHost(commandMissing())).installed(), false);
  });

  test("says no when the claude command fails", async () => {
    /** A command that cannot report its version cannot start a station. */
    const host = new FakeHost({ lines: ["broken install"], exit: 1 });
    assert.equal(await runnerOn(host).installed(), false);
  });

  test("says yes when the claude command answers", async () => {
    /** A machine with Claude Code can start the station. */
    const host = new FakeHost({ lines: ["2.1.348 (Claude Code)"], exit: 0 });
    assert.equal(await runnerOn(host).installed(), true);
  });
});

describe("the agent hooks of a session", () => {
  const guard: AgentHook = { event: "PreToolUse", matcher: "Edit|Write", command: "guard.py" };
  const pushed: AgentHook = { event: "Stop", command: "check-pushed.sh" };

  test("omits --settings when the station has no agent hooks", async () => {
    assert.ok(!(await startArgs()).includes("--settings"));
  });

  test("passes the station's agent hooks through --settings in a new session", async () => {
    const [raw = "null"] = valuesOf(await startArgs({}, [], [], [guard]), "--settings");
    assert.deepEqual(JSON.parse(raw), {
      hooks: { PreToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "guard.py" }] }] },
    });
  });

  test("passes the station's agent hooks through --settings in a resumed session", async () => {
    const [raw = "null"] = valuesOf(await resumeArgs({}, [], [], [guard]), "--settings");
    assert.deepEqual(JSON.parse(raw), {
      hooks: { PreToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "guard.py" }] }] },
    });
  });

  test("maps a Stop agent hook to PreToolUse on StructuredOutput", async () => {
    const [raw = "null"] = valuesOf(await startArgs({}, [], [], [pushed]), "--settings");
    assert.deepEqual(JSON.parse(raw), {
      hooks: { PreToolUse: [{ matcher: "StructuredOutput", hooks: [{ type: "command", command: "check-pushed.sh" }] }] },
    });
  });

  test("replaces a matcher set on a Stop agent hook with StructuredOutput", async () => {
    const withMatcher: AgentHook = { ...pushed, matcher: "Bash" };
    const [raw = "null"] = valuesOf(await startArgs({}, [], [], [withMatcher]), "--settings");
    assert.deepEqual(JSON.parse(raw), {
      hooks: { PreToolUse: [{ matcher: "StructuredOutput", hooks: [{ type: "command", command: "check-pushed.sh" }] }] },
    });
  });
});

describe("how the Claude runner calls a skill", () => {
  test("spells a skill call as its slash command", () => {
    /** Claude Code loads the skill itself when a prompt starts this way. */
    assert.equal(runnerOn(new FakeHost()).skillCall("do-it"), "/do-it");
  });
});

describe("which agent hooks the Claude runner can run", () => {
  function claudeProblem(event: string): string | undefined {
    return runnerOn(new FakeHost()).agentHookProblem({ event, command: "true" });
  }

  for (const event of [
    "PreToolUse",
    "PostToolUse",
    "PostToolBatch",
    "Stop",
    "Interrupt",
    "SubagentStop",
    "Setup",
    "SessionStart",
    "UserPromptSubmit",
  ]) {
    test(`Claude can run an agent hook on ${event}`, () => {
      /** An event Claude Code has gives no problem. */
      assert.equal(claudeProblem(event), undefined);
    });
  }

  for (const event of ["PreTolUse", "preToolUse", "toString"]) {
    test(`Claude cannot run an agent hook on ${event}, and the reason names it`, () => {
      /** Claude Code itself drops an unknown event without a word. */
      assert.match(claudeProblem(event) ?? "", new RegExp(event));
    });
  }
});

describe("a Claude session's id", () => {
  const unknown: Script = {
    lines: [
      closing({
        subtype: "error_during_execution",
        is_error: true,
        startup_failure_reason: "resume_target_not_found",
        errors: ["No conversation found"],
      }),
    ],
    exit: 1,
  };

  function watch(...scripts: Script[]) {
    const told: string[] = [];
    const request = {
      prompt: "Do it.",
      model: "sonnet",
      allow: [],
      commands: [],
      agentHooks: [],
      onSession: (id: string) => void told.push(id),
    };
    return { runner: runnerOn(new FakeHost(...scripts)), request, told };
  }

  test("is told while the session still works", async () => {
    /** The engine hears it from the first message, not from the report. */
    const { runner, request, told } = watch({ lines: [opening()], exit: "open" });
    void runner.run(request);
    await settle();
    assert.deepEqual(told, [SESSION]);
  });

  test("is told while a resumed session still works", async () => {
    /** The engine learns that its message's session has started up again. */
    const { runner, request, told } = watch({ lines: [opening()], exit: "open" });
    void runner.resume({ ...request, sessionId: SESSION });
    await settle();
    assert.deepEqual(told, [SESSION]);
  });

  test("is told once, though every message carries it", async () => {
    /** One session is one notice. */
    const { runner, request, told } = watch(session());
    await runner.run(request);
    assert.deepEqual(told, [SESSION]);
  });

  test("is told only by a resume that found its session", async () => {
    /** Claude's refusal repeats the id it was asked for, which starts no session. */
    const { runner, request, told } = watch(unknown, session());
    await runner.resume({ ...request, sessionId: SESSION }).catch(() => {});
    await runner.resume({ ...request, sessionId: SESSION });
    assert.deepEqual(told, [SESSION]);
  });
});

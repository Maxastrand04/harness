import { describe, test } from "node:test";
import assert from "node:assert/strict";

import type { RunSnapshot } from "../engine/snapshot.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { distinctCalls } from "../runner/runner.ts";
import type { DeniedCall } from "../runner/runner.ts";
import { runnerTable } from "../runner/table.ts";

class CapturingHost implements Host {
  readonly started: { readonly command: string; readonly args: readonly string[] }[] = [];

  startProcess(command: string, args: readonly string[]): HostProcess {
    this.started.push({ command, args: [...args] });
    const answer = { result: "pass", reason: "done", question: null };
    const opening = JSON.stringify({ type: "system", subtype: "init", cwd: "/work", session_id: "s1" });
    const closing = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      api_error_status: null,
      session_id: "s1",
      permission_denials: [],
      result: JSON.stringify(answer),
      structured_output: answer,
    });
    return {
      output: (async function* () {
        yield opening;
        yield closing;
      })(),
      exited: Promise.resolve(0),
      stop() {},
    };
  }

  async folderExists(): Promise<boolean> {
    return true;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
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
    throw new Error("no files");
  }
  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }
  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }
}

describe("distinctCalls", () => {
  test("returns an empty list for no calls", () => {
    assert.deepEqual(distinctCalls([]), []);
  });

  test("drops duplicate tool and target pairs in first-seen order", () => {
    const a: DeniedCall = { tool: "Bash", target: "npm publish" };
    const b: DeniedCall = { tool: "WebFetch", target: "https://example.com" };
    assert.deepEqual(distinctCalls([a, b, { ...a }]), [a, b]);
  });

  test("keeps calls with the same tool and different targets", () => {
    const a: DeniedCall = { tool: "Bash", target: "npm publish" };
    const b: DeniedCall = { tool: "Bash", target: "rm -rf /" };
    assert.deepEqual(distinctCalls([a, b]), [a, b]);
  });

  test("distinguishes an undefined target from a defined one and deduplicates repeats", () => {
    const bare: DeniedCall = { tool: "WebSearch", target: undefined };
    const targeted: DeniedCall = { tool: "WebSearch", target: "harness" };
    assert.deepEqual(distinctCalls([bare, targeted, { tool: "WebSearch", target: undefined }]), [bare, targeted]);
  });
});

describe("runnerTable", () => {
  test("uses empty settings when the settings map has no own claude entry", async () => {
    const host = new CapturingHost();
    const inherited = Object.create({
      claude: { allow: ["Bash(ls)"], deny: [], extraFolders: [], budget: undefined },
    });
    const runner = runnerTable(inherited)["claude"]!(host);
    await runner.run({ prompt: "go", model: "opus", allow: [], commands: [], agentHooks: [], onSession() {} });
    assert.equal(host.started[0]?.args.includes("Bash(ls)"), false);
  });

  test("passes the given claude settings to the claude runner", async () => {
    const host = new CapturingHost();
    const runner = runnerTable({
      claude: { allow: ["Bash(make test)"], deny: [], extraFolders: [], budget: undefined },
    })["claude"]!(host);
    await runner.run({ prompt: "go", model: "opus", allow: [], commands: [], agentHooks: [], onSession() {} });
    assert.equal(host.started[0]?.args.includes("Bash(make test)"), true);
  });
});

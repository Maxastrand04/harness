import { describe, expect, test } from "claude-code/testing";
import type { EngineInterface } from "claude-code";
import { finish } from "../../process.ts";
import { claudeCodeHost } from "../host.ts";

const PROJECT = "/work/shop";
const WORKTREE = "/home/user/.harness/worktrees/shop/login";
const FILE = "/home/user/.config/harness/config.json";

/** A mod interface over one folder and one file, which notes where each process starts. */
function modWith(folders: (string | undefined)[] = []): EngineInterface {
  const known = { mtimeMs: 0, size: 0, isLink: false, version: 1 };
  return {
    process: {
      spawn: async function* ({ cwd }: { cwd?: string }) {
        folders.push(cwd);
        return { code: 0, signal: null };
      },
    },
    fs: {
      exists: async (path: string) => path === WORKTREE || path === FILE,
      stat: async (path: string) => {
        if (path === WORKTREE) return { kind: "dir", ...known };
        if (path === FILE) return { kind: "file", ...known };
        throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
      },
    },
  } as unknown as EngineInterface;
}

describe("the Claude Code host", () => {
  test("starts a process in the folder it is given", async () => {
    /** A run's processes work in its worktree. */
    const folders: (string | undefined)[] = [];
    await finish(claudeCodeHost(modWith(folders), PROJECT).startProcess("npm", ["test"], {}, WORKTREE));
    expect(folders).toEqual([WORKTREE]);
  });

  for (const [what, path, exists] of [
    ["a folder", WORKTREE, true],
    ["a path with nothing at it", "/gone", false],
    ["a file", FILE, false],
  ] as const) {
    test(`says ${exists ? "yes" : "no"} when asked whether ${what} is an existing folder`, async () => {
      /** The engine tells a deleted worktree from one that is there. */
      expect(await claudeCodeHost(modWith(), PROJECT).folderExists(path)).toBe(exists);
    });
  }
});

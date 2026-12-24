import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";

import { readKeybindings } from "../engine/config.ts";
import type { Host } from "../host/host.ts";

const ROOT = new URL("..", import.meta.url);

describe("the errors folders", () => {
  test("MissingFileError keeps its name, message and path", async () => {
    /** A missing-file error from the host's errors folder reads the same as before the move. */
    const { MissingFileError } = await import("../host/errors/missing-file.ts");
    const error = new MissingFileError("/work/repo/config.json");

    assert.ok(error instanceof Error);
    assert.equal(error.name, "MissingFileError");
    assert.equal(error.message, 'No file at "/work/repo/config.json"');
    assert.equal(error.path, "/work/repo/config.json");
  });

  test("the engine recognises the MissingFileError from the host's errors folder", async () => {
    /** The engine treats this error from an optional config file as no file, not as an unreadable one. */
    const { MissingFileError } = await import("../host/errors/missing-file.ts");
    const host = {
      readTextFile: async (path: string): Promise<string> => {
        throw new MissingFileError(path);
      },
      environmentVariable: async () => undefined,
      homeFolder: async () => "/home/user",
    } as Partial<Host> as Host;

    assert.deepEqual(await readKeybindings(host), { ok: true, keybindings: {} });
  });

  test("no error class is declared outside an errors folder", () => {
    /** Every error class sits in its top-level folder's errors folder. */
    const outside = globSync("*/**/*.{ts,tsx,mts}", { cwd: ROOT, exclude: ["node_modules/**"] })
      .filter((file) => !/^[^/]+\/errors\//.test(file))
      .filter((file) => /\bclass\s+\w+\s+extends\s+\w*Error\b/.test(readFileSync(new URL(file, ROOT), "utf8")));

    assert.deepEqual(outside, []);
  });

  test("the host contract file no longer passes on MissingFileError", async () => {
    /** The old location exports nothing under the moved class's name. */
    const contract = await import("../host/host.ts");

    assert.equal("MissingFileError" in contract, false);
  });
});

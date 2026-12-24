import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";

import { MissingFileError } from "../host/errors/missing-file.ts";

const ROOT = new URL("..", import.meta.url);

describe("error classes", () => {
  test("no error class is declared outside an errors folder", () => {
    /** Every error class sits in its top-level folder's errors folder (PCR-0004). */
    const outside = globSync("*/**/*.{ts,tsx,mts}", { cwd: ROOT, exclude: ["node_modules/**"] })
      .filter((file) => !/^[^/]+\/errors\//.test(file))
      .filter((file) => /\bclass\s+\w+\s+extends\s+\w*Error\b/.test(readFileSync(new URL(file, ROOT), "utf8")));

    assert.deepEqual(outside, []);
  });
});

describe("MissingFileError", () => {
  test("carries its name, its message and the path no file exists at", () => {
    /** Code that catches it can tell it apart and say which file is missing. */
    const error = new MissingFileError("/work/repo/config.json");

    assert.ok(error instanceof Error);
    assert.equal(error.name, "MissingFileError");
    assert.equal(error.message, 'No file at "/work/repo/config.json"');
    assert.equal(error.path, "/work/repo/config.json");
  });
});

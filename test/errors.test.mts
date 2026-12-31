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
  test("is an Error", () => {
    assert.ok(new MissingFileError("/work/repo/config.json") instanceof Error);
  });

  test("carries its name", () => {
    assert.equal(new MissingFileError("/work/repo/config.json").name, "MissingFileError");
  });

  test("names the missing file in its message", () => {
    assert.equal(new MissingFileError("/work/repo/config.json").message, 'No file at "/work/repo/config.json"');
  });

  test("carries the path no file exists at", () => {
    assert.equal(new MissingFileError("/work/repo/config.json").path, "/work/repo/config.json");
  });
});

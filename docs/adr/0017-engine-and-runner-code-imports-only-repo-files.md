# ADR-0017: Engine, runner and version control code imports only this repo's own files

**Decision:** Code in `engine/`, `runner/` and `vc/` MUST import only other files of this repo by relative path, and MUST NOT import an npm package or a `node:` module, or build code from strings at runtime.

**Reason:** The alternative was checking the config file with `ajv`, a JSON Schema library. It lost because the Claude Code mod this code runs in loads only the mod's own files and `claude-code`, has no Node, and throws on `new Function` and `eval`, which plain `ajv` needs. Generating an `ajv` checker ahead of time and bundling it would work, but it adds two dev dependencies and a regenerate step after every schema change.

**Consequence:** The config checks are hand-written TypeScript beside `engine/config.schema.json`, so every rule exists twice and the two copies can drift. Files, environment variables and processes reach this code only through `Host`. Tests may still import `node:test` and `node:assert`, since they never run inside a host. A schema that grows conditionals or a second checker is the point to revisit generating one.

**Scope:** `engine/`, `runner/`, `vc/`

**Date:** 2026-12-17

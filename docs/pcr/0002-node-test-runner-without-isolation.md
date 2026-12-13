# PCR-0002: Tests run on Node's built-in runner without isolation

**Decision:** Every test MUST run under `node --test --test-isolation=none`, and code MUST NOT keep mutable state at module top level, since test files share one process.

**Reason:** Measured on 60 files and 1,200 tests: Node without isolation took 0.24s, Vitest without isolation 0.62s, Node with isolation 1.8s, Vitest with isolation 2.3s and `deno test` 3.1s. Slow tests were the main friction named for this project, and Node's runner also needs nothing installed. Vitest lost on speed and a dependency despite its narrower watch reruns.

**Consequence:** Tests import from `node:test` and `node:assert`. TypeScript reaches Node through type stripping, which is why PCR-0001 limits code to erasable syntax, and type errors only surface through `tsc --noEmit`. A test that leaks state into a module breaks other files' tests, so state lives in values passed in, never in module variables. The Claude Code mod's own tests run under `claude plugin test` instead.

**Date:** 2026-12-12

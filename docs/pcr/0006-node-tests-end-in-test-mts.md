# PCR-0006: Node tests end in .test.mts and Claude Code mod tests in .test.ts

**Decision:** A test file that runs under Node MUST end in `.test.mts`, and only a test file that runs under `claude plugin test` may end in `.test.ts` or `.test.tsx`.

**Reason:** The repo root is the Claude Code mod during development, since a mod can't import files outside its own folder. `claude plugin test` runs every `.test.ts` and `.test.tsx` under that folder, has no setting to skip one, and fails on a file that imports `node:test`. The alternative was testing only a packaged copy without the Node tests, which lost because every local test run would need a build first.

**Consequence:** `npm test` matches `test/*.test.mts` and `npm run check:runners` matches `test/runners/*.test.mts`, so neither picks up a mod test, and a Node test in any other folder is skipped without a warning. A Node test with the wrong ending is skipped by `npm test` without a warning and fails `npm run check:claude-code`. `.mts` and `.ts` behave the same here, because `package.json` sets `"type": "module"`.

**Date:** 2026-12-20

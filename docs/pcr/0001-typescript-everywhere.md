# PCR-0001: TypeScript everywhere

**Decision:** All code in this repo MUST be TypeScript, written with only erasable syntax (no `enum`, no `namespace`, no constructor parameter properties), so that Node runs it without a build step, except that a file under `host/claude-code/` that draws the mod's pane, or tests that drawing, MAY use JSX in a `.tsx` file.

**Reason:** The alternative was keeping the Python orchestrator from Custom-skills and sharing only JSON with a TypeScript pane. It lost once the engine moved into the mod, which runs TypeScript only, and the planned OpenCode and pi hosts are TypeScript too. Erasable-only syntax lost against full TypeScript because full TypeScript needs a compile step before Node can run a test. JSX is allowed for the pane because Claude Code compiles `.tsx` itself and Node never loads those files. Calling the elements as plain functions in a `.ts` file lost because deeply nested layouts are harder to read that way, though it needed no exception.

**Consequence:** The 1,095-line Python orchestrator gets ported, not moved. Type errors are caught by `tsc --noEmit`, and in the mod's own files by `claude plugin validate --strict`, not by running code, so a lint step has to run them. Shared config shapes are TypeScript types next to the JSON Schema that checks the config file. A Node test can't import a `.tsx` file, so logic a Node test needs stays in a `.ts` file. A `.tsx` file anywhere else breaks this record.

**Date:** 2026-12-19

# PCR-0001: TypeScript everywhere

**Decision:** All code in this repo MUST be TypeScript, written with only erasable syntax (no `enum`, no `namespace`, no constructor parameter properties), so that Node runs it without a build step.

**Reason:** The alternative was keeping the Python orchestrator from Custom-skills and sharing only JSON with a TypeScript pane. It lost once the engine moved into the mod, which runs TypeScript only, and the planned OpenCode and pi hosts are TypeScript too. Erasable-only syntax lost against full TypeScript because full TypeScript needs a compile step before Node can run a test.

**Consequence:** The 1,095-line Python orchestrator gets ported, not moved. Type errors are caught by `tsc --noEmit`, not by running code, so a lint step has to run it. Shared config shapes are TypeScript types next to the JSON Schema that checks the config file.

**Date:** 2026-12-12

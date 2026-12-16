# ADR-0016: Each runner reports whether it is installed

**Decision:** Every runner MUST implement its own `installed()` check, and the config loader MUST refuse a station whose runner is missing from the runner table or whose `installed()` reports false.

**Reason:** The alternative was treating a runner as installed whenever its name is in the runner table. It lost because the table only says the harness has code for a runner, not that its CLI is on this machine, so a station naming `claude` where Claude Code is missing would pass the loader and fail only once the run reached that station.

**Consequence:** Adding a runner means writing how to detect its CLI, such as looking for its command. The loader builds every runner a state machine names before the run starts, so a slow `installed()` slows every run's start. A fake runner in tests has to answer `installed()` too.

**Scope:** `runner/runner.ts`, `engine/`

**Date:** 2026-12-14

# ADR-0034: The runner's CLI runs agent hooks

**Decision:** The engine MUST hand a station's agent hooks to its runner and MUST NOT run one itself, and the config loader MUST refuse a station with an agent hook its runner or rerun runner cannot run.

**Reason:** Two alternatives lost. The engine running each hook and resuming the session when one refuses would work for every runner, but the engine never sees a single tool call, so a hook that guards files before an edit could not exist. Letting a runner skip a hook it cannot run lost because Claude Code itself drops an unknown event without a warning, so a misspelled guard would leave the files it guards open.

**Consequence:** An agent hook's event and matcher are in the runner's own spelling, so one written for Claude Code may be refused on another runner. Every runner answers whether it can run a given hook, and one without hooks refuses them all. The CLI decides the order hooks run in and how often one may refuse. A hook runs with the user's full permissions, whatever the allow and deny lists say, so it needs no allow rule. A snapshot holds the hooks a run started with, so a resumed session gets the same ones.

**Scope:** `engine/`, `runner/`

**Date:** 2026-12-22

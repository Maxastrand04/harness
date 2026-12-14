# ADR-0014: User settings live in the global config, never in the mod's userConfig

**Decision:** Every setting a user changes MUST live in the global config, one JSON file at `~/.config/harness/config.json` or the path in `HARNESS_CONFIG`, and the harness MUST NOT read or declare the Claude Code mod's `userConfig`.

**Reason:** The alternative was a split, with pane appearance and keybindings in `userConfig` and engine settings in the JSON file. It lost for three reasons. Every `userConfig` edit reloads the mod and interrupts a running station (ADR-0008). OpenCode, pi, agy and Codex have no `userConfig`, so settings stored there would not follow the user to those hosts. And a later settings window in the pane needs one file and one JSON Schema to edit, not two stores.

**Consequence:** Users edit JSON by hand until the pane gets a settings window. A Claude Code user who expects plugin options in Claude Code's own menu finds none there. The loader has to accept sections that `engine/` never reads, such as host settings, and pass them to the host unchecked. Repo-specific validators stay in the repo config, per ADR-0010.

**Scope:** `engine/`, `host/`

**Date:** 2026-12-13

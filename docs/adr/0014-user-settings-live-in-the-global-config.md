# ADR-0014: User settings live in the global config, never in the mod's userConfig

**Decision:** Every setting a user changes MUST live in the global config, one JSON file at `~/.config/harness/config.json` or the path in `HARNESS_CONFIG`, unless it describes one project, in which case it MUST live in that project's repo config, and the harness MUST NOT read or declare the Claude Code mod's `userConfig`.

**Reason:** The alternative was a split, with pane appearance and keybindings in `userConfig` and engine settings in the JSON file. It lost for three reasons. Every `userConfig` edit reloads the mod and interrupts a running station (ADR-0008). OpenCode, pi, agy and Codex have no `userConfig`, so settings stored there would not follow the user to those hosts. And a later settings window in the pane can edit plain JSON files with a JSON Schema each, not a host's own store. Keeping project settings in the global config too lost, because one value would apply to projects it does not fit, such as worktrees in a folder without git.

**Consequence:** Users edit JSON by hand until the pane gets a settings window. A Claude Code user who expects plugin options in Claude Code's own menu finds none there. The loader has to accept sections that `engine/` never reads, such as host settings, and pass them to the host unchecked. Validators (ADR-0010) and worktrees (ADR-0039) are set per project in the repo config.

**Scope:** `engine/`, `host/`

**Date:** 2027-01-01

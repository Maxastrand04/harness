# ADR-0006: The engine runs inside a host and never touches the host's API

**Decision:** The state machine engine MUST run in-process inside a host, the Claude Code mod first, and code in `engine/` MUST reach processes, storage and progress updates only through the host interface it is handed, never through the mod's `$` or any other host's API.

**Reason:** Two alternatives lost. A separate orchestrator process that the mod talks to through a mailbox file, as Custom-skills ADR-0029 chose, needs a second runtime and a polling channel, and the mod can still only watch. An engine written straight against `$` would be simplest today but would have to be rewritten for each later host: OpenCode, pi, nvim and a headless CLI for cron.

**Consequence:** A run only happens while a host is running it, so in v1 a Claude Code session with the mod has to be open. The mod's pane, slash command and agent tools all call the same engine entry point. A new host is a new implementation of the host interface, with no change to `engine/`. Unloading the mod kills the stations it spawned, which ADR-0008 handles.

**Scope:** `engine/`, `host/`

**Date:** 2026-12-12

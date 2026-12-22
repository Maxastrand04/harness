# ADR-0035: The Claude runner puts Stop hooks on the report

**Decision:** The Claude runner MUST run a station's `Stop` agent hooks when the session hands in its report, as hooks on that tool call, and MUST NOT pass them to Claude Code as `Stop` hooks.

**Reason:** The alternative was passing `Stop` hooks through unchanged. It lost because Claude Code 2.1.356 runs a `Stop` hook under `--json-schema` but ignores its refusal, and every station uses that flag (ADR-0005), so the session ended with `pass` anyway. Refusing the report keeps the same session working. Asking users to write a hook on the report tool themselves lost because its name is Claude Code's own detail.

**Consequence:** A `Stop` hook's script gets a tool call as its input, with the report in it, not a `Stop` event. It runs for `pass`, `fail` and `halt` alike, so a script that should let a halt through has to read the report. Claude Code gives up after five refused reports, and the station then halts. A refused report shows up among Claude's refused calls, so the runner leaves it out of `denied`.

**Scope:** `runner/claude/`

**Date:** 2026-12-22

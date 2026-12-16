# ADR-0019: The base allow list never merges or closes

**Decision:** Claude's base allow list MUST NOT allow a command that merges a pull request or closes an issue or pull request.

**Reason:** Unknown. Found as a comment in `runner/claude/permissions.ts`, quoted:

> Issues, pull requests and CI. No merge and no close.

**Consequence:** A new `gh` rule in the base list has to leave merging and closing out, so a broad rule such as `Bash(gh pr:*)` is a breach. A user who wants stations to merge or close allows it in their own global config, per ADR-0002.

**Scope:** `runner/claude/permissions.ts`, `BASE_PERMISSIONS`

**Status:** found

**Date:** 2026-12-16

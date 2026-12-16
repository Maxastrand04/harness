# ADR-0019: The base allow list never merges or closes

**Decision:** Claude's base allow list MUST NOT allow a command that merges a pull request or closes an issue or pull request.

**Reason:** Merging a pull request or closing an issue or pull request are sensitive actions that a model should not be allowed to take by default. Allowing them should be an explicit user config decision rather than part of the base allow list.

**Consequence:** A new `gh` rule in the base list has to leave merging and closing out, so broad rules such as `Bash(gh pr:*)` or `Bash(gh api:*)` are a breach. A user who wants stations to merge or close allows it in their own global config, per ADR-0002.

**Scope:** `runner/claude/permissions.ts`, `BASE_PERMISSIONS`

**Date:** 2026-12-16

# ADR-0033: Chords Claude Code already binds are found at key press

**Decision:** The Claude Code host MUST learn that Claude Code binds a chord from the action named on the key press itself, and this repo MUST NOT hold a copy of Claude Code's bindings.

**Reason:** Three alternatives lost. A table copied from Claude Code's docs gives a warning when the mod loads, but goes stale with every new binding and misses the user's own `keybindings.json`. Downloading the docs page at load needs a network, depends on the page's layout and describes the newest version instead of the installed one. Pressing each chord from the mod at load is not possible, since a mod can hear keys and not send them.

**Consequence:** The user learns that a chord is taken the first time they press it, not at load. Claude Code never reports a sequence it already binds, so an action bound to one does nothing and no warning shows. Chords that can never reach a mod, such as `ctrl+c`, are a fact about the mod API and not a copy of its bindings, so the host may list those. A call that looks up a binding, if the mod API gains one, is the point to revisit this.

**Scope:** `host/claude-code/`

**Date:** 2026-12-20

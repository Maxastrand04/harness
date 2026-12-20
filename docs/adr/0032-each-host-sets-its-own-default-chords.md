# ADR-0032: Each host sets its own default chords

**Decision:** Every host MUST hold its own default chord for every action, and code shared between hosts MUST NOT hold a default chord.

**Reason:** The alternative was one default set shared by every host, so that an unconfigured user presses the same keys everywhere. It lost because a chord that is free in Claude Code may be taken in nvim or OpenCode, and a shared set would have to avoid every host's own keys at once.

**Consequence:** The action names are shared and the defaults are not, so a new action needs a default in every host. A user who wants the same chords in two hosts sets them in the `keybindings` section, which every host reads (ADR-0015).

**Scope:** `host/`, `ui/`

**Date:** 2026-12-20

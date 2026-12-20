# ADR-0015: Keybindings are one section of the global config that every host reads

**Decision:** Keybindings MUST live in a top-level `keybindings` section of the global config that maps action names to chords, and every host MUST read that one section, never a keybinding section of its own.

**Reason:** The alternative was a keybinding block per host, such as `hosts.claudeCode.keybindings`. It lost because a user who moves between Claude Code, OpenCode, pi and nvim would have to bind the same pane actions once per host and keep the copies in step.

**Consequence:** Every chord uses one spelling, and each host translates it into its own key system. A chord a host cannot express or already binds stays off in that host, and the host tells the user, when it loads if it can know by then and otherwise when the user presses the chord. Action names are a contract every host implements, so adding one means adding it to each host. `engine/` never reads the section, per ADR-0006.

**Scope:** `host/`

**Date:** 2026-12-20

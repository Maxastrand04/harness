# ADR-0031: Chords use Claude Code's spelling with one name per key

**Decision:** A chord in the `keybindings` section MUST be written as lowercase key names joined by `+`, with a space between the chords of a sequence and `ctrl`, `alt`, `shift` and `cmd` as the only modifier names.

**Reason:** Two alternatives lost. Vim's spelling, such as `<C-h>`, is familiar only to vim users, while Claude Code's own keybindings file already uses `+` and spaces. Single chords without sequences would be simpler to read, but a host such as nvim, where sequences are common, would then need a second spelling. Claude Code's aliases, such as `option` for `alt`, were left out so that every key has one name.

**Consequence:** Text such as `option+h` or `Ctrl+H` is a chord the harness cannot parse, so the action stays off and the user is told. Each host translates this spelling into its own key system and turns off what it cannot hear, per ADR-0015, such as `cmd` chords in Claude Code.

**Scope:** the `keybindings` section, `host/`, `ui/`

**Date:** 2026-12-20

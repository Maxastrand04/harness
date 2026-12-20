# ADR-0030: ui/ says what the pane shows and each host draws it

**Decision:** Code in `ui/` MUST only turn harness data into a plain description of what the pane shows, and MUST NOT use a host's API or hold drawing code such as JSX, which lives in that host's folder under `host/`.

**Reason:** Three alternatives lost. Keeping the whole pane in `host/claude-code/` makes every later host repeat the counting, timers, wording and colours. Sharing the JSX drawing between hosts fails because pi writes its interface as classes that return lines of text and doesn't load `.tsx`, and OpenCode's elements take other settings than Claude Code's. Keeping each host's drawing in a folder under `ui/` splits one host's code over two top-level folders.

**Consequence:** What the pane shows is tested without a host. A new host writes its own drawing of the same description. Anything a host should show has to be expressible in the description first, so a new kind of content means changing `ui/` and every host's drawing. A `.tsx` file in `ui/` breaks this record and PCR-0001.

**Scope:** `ui/`, `host/`

**Date:** 2026-12-19

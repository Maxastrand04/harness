# ADR-0001: tdd-ticket's orchestrator and pane move into this repo

**Decision:** The orchestrator and ticket pane MUST live only in this repo, and Custom-skills MUST NOT keep an orchestrator or pane of its own once tdd-ticket's routes run from here.

**Reason:** The alternative was starting clean beside the working `kanban/tdd-ticket/orchestrator.py` and `mods/ticket-pane/`. It lost because two orchestrators and two panes would need every fix made twice, and tdd-ticket's routes are the first real users of whatever generic shape this repo takes.

**Consequence:** Custom-skills keeps only the station skills, and tdd-ticket stops being self-contained under its ADR-0001. Its ADRs on the orchestrator and pane (0014 to 0031) have to be carried over, amended or retired here, not left to drift there.

**Date:** 2026-12-11

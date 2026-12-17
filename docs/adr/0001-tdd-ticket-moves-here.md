# ADR-0001: This repo holds the only orchestrator and pane

**Decision:** The orchestrator and its pane MUST live only in this repo, and Custom-skills MUST NOT keep an orchestrator or pane of its own once tdd-ticket runs on the harness.

**Reason:** The alternative was starting clean beside the working `kanban/tdd-ticket/orchestrator.py` and `mods/ticket-pane/`. It lost because two orchestrators and two panes would need every fix made twice.

**Consequence:** Custom-skills keeps only skills. What tdd-ticket needs beyond the general orchestrator, such as its state machines, checks and setup scripts, lives in its user's own config, never here (ADR-0022). Custom-skills' ADRs on the orchestrator and pane (0014 to 0031) have to be retired once their code is gone. The Python orchestrator runs tdd-ticket until then.

**Date:** 2026-12-17

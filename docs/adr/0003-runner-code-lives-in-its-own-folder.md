# ADR-0003: Runner-specific code lives in runner/<name>/

**Decision:** Everything specific to one runner, including how a session starts and resumes, model names, and tool lists, MUST live in `runner/<name>/`, and code outside `runner/` MUST NOT name a runner.

**Reason:** The alternative was runner checks spread through the orchestrator, as `tdd-ticket` grew them. It lost because adding Codex, OpenCode, pi or Antigravity must take one ticket and one to three files, which only holds if every runner implements the same interface in its own folder.

**Consequence:** The orchestrator talks to runners through one interface, so a feature one runner lacks has to be expressible as "not supported" by that interface. A runner folder that grows past three files is a sign the interface is wrong.

**Date:** 2026-12-11

# ADR-0036: Problems pause the run for the main agent

**Decision:** Anything that stops a run other than a station's outcome, a validator's verdict or a visit limit MUST pause the run on a problem that goes to the main agent, and MUST NOT be reported as a `halt`.

**Reason:** The alternative was one kind of stop, a halt whose question says what broke, as the engine did before. It lost because a halt's question is for the user and the main agent may never answer it, while most breakages, such as a missing command or a folder on no branch, are practical ones the main agent can fix by itself. With one kind of stop the main agent has to guess from the wording which it got.

**Consequence:** A paused run keeps its place and takes a retry, never an answer, and a halted one takes an answer, never a retry. A retry repeats only the step that broke and does not count as a visit, so a visit limit never ends a run for its breakages. The engine never retries by itself, so nothing but the message's wording stops a main agent that retries forever. Code that adds a new way for a run to break has to pause the run with the step and what was printed. A run whose state can't be saved can't be paused either, so it still fails outright.

**Scope:** `engine/`, `runner/`, `host/`

**Date:** 2026-12-27

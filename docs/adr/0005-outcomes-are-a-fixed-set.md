# ADR-0005: Station outcomes are a fixed set

**Decision:** A station MUST end in exactly one of `pass`, `fail` or `halt`, taken from the station's report and then from validators, and state machine transitions MUST be keyed on those three alone. Every runner MUST return the same report to the engine: `result`, `reason`, `question` for a halt, and the runner's `sessionId`.

**Reason:** The alternative was letting a station return outcomes of its own, such as review returning `spec-drift` to route back to a different station than `smells`. It lost because the engine would have to parse what a skill wrote to tell them apart, which is the commit-subject matching Custom-skills ADR-0017 found broke whenever a skill's wording changed. A fixed report the engine asks for is not skill wording: runners with structured output (`claude --json-schema`, `codex exec --output-schema`) enforce its shape, and the others end with the fixed text block tdd-ticket's stations already use.

**Consequence:** A station's `fail` or `halt` stands as reported. A station's `pass` still has to clear every validator, and a failed validator turns it into `fail`. Two different failures of one station go to the same next station, so the carried `reason` has to say what went wrong. How a runner produces the report stays in `runner/<name>/`. Station-defined outcomes are a later version and need this record amended.

**Date:** 2026-12-12

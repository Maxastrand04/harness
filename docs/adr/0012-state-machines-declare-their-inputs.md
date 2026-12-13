# ADR-0012: State machines declare their inputs, and the engine does not read them

**Decision:** Each state machine MUST declare the inputs a run needs, by name and whether required, the engine MUST refuse to start a run missing a required input, and code in `engine/` MUST NOT branch on any input's name or value.

**Reason:** The alternative was teaching the engine tdd-ticket's inputs, such as the level and the acceptance command, as fixed fields. It lost because the bug, prototype and UI state machines need different inputs, and an engine with tdd fields built in would need changing for each new state machine.

**Consequence:** `harness_start` and `/run` take inputs as names and values, and every station's prompt gets them. A check that depends on an input, such as running the acceptance command, is a validator of that state machine, which reads the input itself.

**Scope:** `engine/`

**Date:** 2026-12-13

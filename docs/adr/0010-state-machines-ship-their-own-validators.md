# ADR-0010: State machines ship their own validators

**Decision:** A state machine MAY define validators next to its own config, and validators in a repo's `.harness/` MUST be only those specific to that repo; when both define a name, the repo's MUST win.

**Reason:** The alternative was keeping every validator in `.harness/`. It lost because checks that belong to a state machine, such as a commit subject rule or an acceptance command, are the same in every repo, and copying them into each repo's `.harness/` would let the copies drift apart.

**Consequence:** A station's validators can come from two places, so the engine resolves each name against the repo first and the state machine second, and the pane has to show which one ran. A repo can override a state machine's check by defining one with the same name, deliberately or by accident.

**Scope:** `engine/`

**Date:** 2027-01-01

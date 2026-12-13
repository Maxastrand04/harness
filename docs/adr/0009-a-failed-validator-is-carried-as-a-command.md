# ADR-0009: A failed validator is carried back as a command to rerun

**Decision:** When a validator fails, the engine MUST carry to the next station the validator's name, its exact command, its exit code and the commit it failed on, and for CI the failed run ids with `gh run view <id> --log-failed`, and MUST NOT carry the validator's output itself. Every station prompt MUST get the engine's fixed Validation block listing the run's validators, and the engine MUST add each validator command to that station's allow list for the run.

**Reason:** Two alternatives lost. Carrying a cut of the output, such as the last 200 lines, can cut off the line that explains the failure and leaves the station guessing. Having the engine summarise the output needs a model call or a parser per tool. Pointing at the command lets the station read the full output, and rerun it to confirm its fix. Naming the CI run ids answers Custom-skills ADR-0031's concern about prose telling a model which `gh` calls to make, because the engine has already found the failed runs.

**Consequence:** Skills never mention validation, since the engine adds it to every prompt. Each validator runs at least twice per station, once by the agent and once by the engine, which never takes the agent's word that it passed. A validator command that is flaky, or that depends on state the agent can change, can pass on the agent's rerun while the engine still fails it.

**Scope:** `engine/`

**Date:** 2026-12-12

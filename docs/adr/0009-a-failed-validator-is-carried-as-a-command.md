# ADR-0009: A failed validator is carried back as a command to rerun

**Decision:** The engine MUST run every validator a station names before it acts on a failure, MUST carry on each failed validator's name with the exact command and its exit code, or for CI the reason and the commands that read the failed logs, and MUST NOT carry a validator's output itself. The prompt of a station that names validators MUST get the engine's fixed Validation block listing that station's validators, and the engine MUST let the session run those commands and the commands of any failure carried to it.

**Reason:** Four alternatives lost. Stopping at the first failed validator saves a wait for CI, but hides the other failures from a model that can fix them together. Listing the validators of every station in the run would tell a station that writes failing tests that the tests must pass. Carrying a cut of the output, such as the last 200 lines, can cut off the line that explains the failure and leaves the station guessing. Having the engine summarise the output needs a model call or a parser per tool. Pointing at the command lets the station read the full output, and rerun it to confirm its fix.

**Consequence:** Skills never mention validation, since the engine adds it to the prompt. A station whose tests fail still waits for CI before the run moves. A validator cannot count on the ones before it having passed. The commands that read a failed CI log come from the version control module that judged the checks, so the engine passes them on without knowing the service (ADR-0023). Each runner turns the commands into its own allow rules, since the engine does not know their syntax (ADR-0003). Each validator command runs at least twice per station, once by the agent and once by the engine, which never takes the agent's word that it passed. A validator command that is flaky, or that depends on state the agent can change, can pass on the agent's rerun while the engine still fails it. The engine does not check for uncommitted work, so a command judges the files as they are.

**Scope:** `engine/`

**Date:** 2026-12-17

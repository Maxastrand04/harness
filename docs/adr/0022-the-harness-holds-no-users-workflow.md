# ADR-0022: The harness holds no user's workflow

**Decision:** Code in this repo MUST NOT hold a state machine, station, skill, check, setup script or pane view that serves one user's way of working. Those MUST come from the global config, the repo config or the skills a station runs.

**Reason:** The alternative was porting tdd-ticket into the harness as its first built-in workflow, with its ticket gate and setup as host tools, its commit checks as built-in validators and its decisions checklist in the pane. It lost because its labels, branch names, commit subjects and PR comments mean nothing to another user, and every new workflow would have meant a change to the harness.

**Consequence:** A workflow that needs something config cannot express gets a general feature here, never a special case. Scripts sit beside the global config, in any language, and the harness only ever runs a command. A script can be run two ways. A station's skill can tell the model to run it and use the result, or a validator can have the engine run it and judge the station. Only the second is enforced, since a model can skip a command or misreport it. A test or example in this repo uses made-up stations and skills.

**Date:** 2026-12-17

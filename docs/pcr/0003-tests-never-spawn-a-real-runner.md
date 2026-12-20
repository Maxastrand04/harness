# PCR-0003: The default suite never spawns a real runner

**Decision:** Tests in the default suite MUST use an in-memory fake runner and fake host, and any test that starts a real agent CLI MUST live in the separate runner suite, which runs before a release, on a schedule, by hand, and on a pull request only when it changes that runner's own code or tests.

**Reason:** The alternative was testing each runner against its real CLI in the normal suite and in CI. It lost because a real agent session takes seconds to minutes and costs money, which makes every run of the suite slow, while the engine's logic needs only the runner interface. Real runner behaviour still has to be checked, since CLIs change flags between versions, so it gets its own suite rather than none.

**Consequence:** Every runner in `runner/<name>/` needs tests in the runner suite as well as passing the shared fake-based tests. A CLI change that breaks a runner shows up at the next run of the suite, which may be a pull request that did not cause it. A runner test plays the model with scripted replies where the CLI allows it, so the job needs credentials only for a runner whose CLI does not.

**Date:** 2026-12-20

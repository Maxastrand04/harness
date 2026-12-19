# ADR-0028: Tests never read a user's config

**Decision:** A test MUST write the config it runs on in the test itself, runner and model names included, and MUST NOT read or copy a config file a user edits, such as the global config.

**Reason:** The alternative was starting each test from a copy of the real settings file, as the old `tdd-ticket` tests did, which also checks that the file still works. It lost because an edit to that file then changes which runner the tests start. On 2026-12-19 an uncommitted edit moved two stations from `claude` to `agy`, the Antigravity CLI. The tests faked only `claude`, so they started the real `agy` 578 times and used up the user's Gemini quota. PCR-0003 keeps real runners out of the default suite, but the runner suite starts real ones on purpose, so a config read there would pick which account pays.

**Consequence:** Changing a user's config never changes what a test starts or whether it passes. A test in the runner suite names the one runner and model it may start. No test shows that a user's own config is valid, so that check stays with the config loader when a run starts. A test that needs a realistic config keeps its own copy, which has to be updated by hand when the schema changes.

**Scope:** `test/`, `host/`, the runner suite

**Date:** 2026-12-19

# ADR-0018: Stations commit with plain git

**Decision:** The harness MUST NOT ship a commit tool that stations are forced through, and a runner's base lists MUST allow plain commits and pushes.

**Reason:** The alternative was porting `commit.py` from Custom-skills, which fixed every commit subject and pushed in the same call while plain `git commit` and `git push` were denied. It existed because the old orchestrator read its state from commit subjects, so one badly worded subject could stop a run. It lost because the engine keeps its state in the snapshot (ADR-0007) and takes outcomes from the report (ADR-0005), so no subject has to be exact, and a forced tool would make every user commit one user's way.

**Consequence:** Commit subjects vary between stations, so nothing in `engine/` may read meaning from them. A user who wants a stricter rule denies plain commits in their own global config, or adds a validator or an agent hook (ADR-0034), such as one that refuses to end a session with unpushed work. Force pushes and remote branch deletes stay on the base deny list, since they lose work.

**Scope:** `engine/`, `runner/`

**Date:** 2026-12-22

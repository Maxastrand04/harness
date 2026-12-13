# ADR-0007: Run state is a snapshot the host stores at every transition

**Decision:** The engine MUST write a run's full snapshot, holding the state machine, current station, visit counts, carried context, answers and the last seen head commit, through the host's storage at every transition, and MUST refuse to resume a run whose branch head no longer matches the snapshot.

**Reason:** Three alternatives lost. Keeping the run only in memory loses it on every mod reload and session end. Passing everything as arguments, as Custom-skills ADR-0015 did, cannot carry visit counts and context across back edges without the caller holding them. A state file in the repo is a second record the user has to manage. In the mod the snapshot sits in `$.state`, which survives reloads, copied to `$.store`, which survives sessions, so no file is involved.

**Consequence:** Git stays the record of code, and the snapshot is the record of the run's position. A commit made by hand mid-run blocks resuming, and the user has to start the run again or accept the new head. Each host has to supply storage that survives its own restarts.

**Scope:** `engine/`

**Date:** 2026-12-12

# ADR-0007: Run state is a snapshot the host stores at every transition

**Decision:** The engine MUST write a run's full snapshot, holding the state machine, current station, visit counts, carried context and answers, through the host's storage at every transition, under an id of the run's own.

**Reason:** Four alternatives lost. Keeping the run only in memory loses it on every mod reload and session end. Passing everything as arguments, as Custom-skills ADR-0015 did, cannot carry visit counts and context across back edges without the caller holding them. A state file in the project is a second record the user has to manage. Storing the run under its git branch, and refusing to resume once the branch's head commit moved, ties every run to git (ADR-0023). In the mod the snapshot sits in `$.state`, which survives reloads, copied to `$.store`, which survives sessions, so no file is involved.

**Consequence:** The snapshot is the record of the run's position and says nothing about the files the stations changed. The engine does not notice work done by hand while a run is halted, so a user who wants that caught adds a validator for it. A project folder has at most one run that has not ended, since two would change the same files. Two runs at once need two folders, such as two git worktrees. Each host has to supply storage that survives its own restarts.

**Scope:** `engine/`

**Date:** 2026-12-17

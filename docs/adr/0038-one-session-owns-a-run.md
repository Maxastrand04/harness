# ADR-0038: One host session owns a run from start to end

**Decision:** A run that has not ended MUST have exactly one owner, the host session that started it or took it over, and only the owner MUST be able to answer, retry, recover or end it. A run MUST NOT change owner while its owner's process exists.

**Reason:** Three alternatives lost. Trusting one engine's memory to tell whether a run is being worked on fails once two sessions are open in one folder, since each takes the other's run for a killed one and resumes its agent session. Ownership that expires unless it is renewed needs timers, makes a crash wait for the expiry, and can hand a run over while its owner's laptop sleeps. A guard in recovery alone would still let a second session end a run whose agent keeps working.

**Consequence:** The owner is stored with the run, and each host has to tell whether an owner's process still exists. A mod reload keeps the process, so the session still owns its runs. A session that hangs without exiting keeps its runs until the user closes it. A run stays owned while it is halted or paused, so its question can only be answered in the session that owns it. Two sessions that claim a free run at the same moment must not both get it, so the host's storage has to refuse the second.

**Scope:** `engine/`, `host/`

**Date:** 2027-01-01

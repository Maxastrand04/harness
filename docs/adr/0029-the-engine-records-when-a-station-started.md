# ADR-0029: The engine records when a station started

**Decision:** The engine MUST write the time the run entered its current station into the run's snapshot, and a host MUST work out a station's running time from that value, never from a start time of its own.

**Reason:** Two alternatives lost. Keeping the start time in the pane's memory restarts every timer when the mod reloads. Having each host note the time when a progress update arrives makes every later host write and test the same thing again. The engine starts the station, so it knows the moment first.

**Consequence:** The time is saved once per station visit, and a host counts up from it without saving anything. A run whose host died mid-station still says it is running, so its timer includes the time nobody was working. A snapshot stored before this record has no start time, and a host shows that station without a timer.

**Scope:** `engine/`, `host/`

**Date:** 2026-12-19

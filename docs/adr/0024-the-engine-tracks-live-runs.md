# ADR-0024: The engine tracks which run a live process belongs to

**Decision:** The link from a run's id to the station working on it MUST be kept in memory by one engine object that the host creates and starts, answers and ends every run through, and a host MUST NOT be asked to track which run a process belongs to.

**Reason:** The alternative was keeping the engine a set of separate functions and giving the host interface a method that stops a run's processes. It lost because every host would have to write and test the same tracking again. A variable in an engine module was never open, since PCR-0002 forbids it.

**Consequence:** A host creates one engine object when it loads and keeps it for as long as it lives. A run ended through a second engine object, or after the host restarted, is only marked as ended, because that object knows of no live process to stop.

**Scope:** `engine/`, `host/`

**Date:** 2026-12-18

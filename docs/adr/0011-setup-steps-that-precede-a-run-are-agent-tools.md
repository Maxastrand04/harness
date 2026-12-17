# ADR-0011: Steps that must finish before a run are agent tools, not stations

**Decision:** Work a skill needs done before the user's interactive part of it, such as tdd-ticket's gate and setup, MUST be exposed by the host as agent tools the skill calls, and MUST NOT be a station of the state machine.

**Reason:** The alternative was making gate and setup the first stations of each tdd state machine. It lost because tdd-ticket's setup must finish before the architect grill, which runs in the chat with the user, and a station runs headless, so a station-based setup would either need the grill to become a station, breaking ADR-0004, or would make the run start, stop for the grill and start again.

**Consequence:** A skill like tdd-ticket keeps its interactive steps in the chat and calls tools for the scripted ones, then calls `harness_start`. These tools run no model and need no runner. Each one is part of the host's tool list, so adding one for a new state machine changes the host.

**Scope:** `host/`

**Status:** retired

**Date:** 2026-12-17

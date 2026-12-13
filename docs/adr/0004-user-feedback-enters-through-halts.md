# ADR-0004: User feedback enters a run through halts

**Decision:** A station MUST get input from the user only by ending with a `halt` outcome and being resumed with the answer, and the orchestrator MUST NOT run a station as an interactive session.

**Reason:** The alternative was interactive stations that take over the main chat while the user gives feedback, for the UI and prototype state machines. It lost because every runner would then need two ways to run a station, headless and interactive, while halts already carry a question out and an answer back.

**Consequence:** A feedback loop, such as a UI station iterating on a design, is a station that halts each pass and transitions back to itself with the answer as context. How the user sees the work in progress, such as a screenshot, is the station's job, not the orchestrator's. Each pass counts against the station's visit limit.

**Date:** 2026-12-12

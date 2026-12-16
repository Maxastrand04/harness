# ADR-0020: The fail transition picks who gets a failure

**Decision:** When validators fail, the engine MUST follow the station's fail transition, which either names a station, started in a new session, or is `resume`, which continues the same session, and MUST treat a missing fail transition as `resume`. This MUST hold whether or not the user was asked first.

**Reason:** The alternative was sending every answered halt back into the halted session, as ADR-0013 does for a station's own question. It lost because it decides for the user who fixes a failure: some state machines have a separate fixer, and others want the session that did the work to go on until its validators pass. Ending the run on a missing fail transition lost because a validator failure would then stop a machine that names no fixer at its first red test.

**Consequence:** `onValidatorFail` only decides whether the user is asked (ADR-0005), and the transition decides where the failure goes, with the user's answer if there is one. Every `resume` counts as a visit, so the visit limit is what ends a station whose validators never pass. No station may be named `resume`. A station that itself reports `fail` with no fail transition still ends the run.

**Scope:** `engine/`

**Date:** 2026-12-16

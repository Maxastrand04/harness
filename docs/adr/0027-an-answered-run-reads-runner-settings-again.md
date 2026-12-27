# ADR-0027: An answered or retried run reads its runner settings from the config again

**Decision:** When a halted run is answered or a paused run is retried, the host MUST read the runner settings, such as allow and deny rules, from the global config again, and the snapshot MUST NOT store them.

**Reason:** The alternative was storing the settings in the snapshot when the run starts, beside the state machine. It lost because a user who adds an allow rule while a run is halted or paused expects the rest of the run to use it. Reading the state machine again too lost because an edit could remove the station the run stands in. Saving one read of a small file is not worth losing that.

**Consequence:** The state machine is fixed when the run starts, and the runner settings are not. A mistake in the state machine, such as a wrong model name, can't be fixed inside the run, so the run has to be ended and started again. A config that is broken when the answer or retry comes refuses it with its problems, and the run stays where it is until the config is fixed. The same holds when the run's state machine is no longer in the config.

**Scope:** `host/`, `engine/snapshot.ts`

**Date:** 2026-12-27

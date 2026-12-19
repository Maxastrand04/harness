# ADR-0027: An answered run reads its runner settings from the config again

**Decision:** When a halted run is answered, the host MUST read the runner settings, such as allow and deny rules, from the global config again, and the snapshot MUST NOT store them.

**Reason:** The alternative was storing the settings in the snapshot when the run starts, beside the state machine. It lost because a user who adds an allow rule while a run is halted expects the rest of the run to use it. Saving one read of a small file is not worth losing that.

**Consequence:** The state machine is fixed when the run starts, and the runner settings are not. A config that is broken when the answer comes refuses the answer with its problems, and the run stays halted until the config is fixed. The same holds when the run's state machine is no longer in the config.

**Scope:** `host/`, `engine/snapshot.ts`

**Date:** 2026-12-19

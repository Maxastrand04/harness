# ADR-0027: A run that is answered, retried or recovered reads its runner settings from the config again

**Decision:** When a halted run is answered, a paused run is retried, or a run is recovered after the host restarted, the host MUST read the runner settings, such as allow and deny rules, from the global config again, and the snapshot MUST NOT store them.

**Reason:** The alternative was storing the settings in the snapshot when the run starts, beside the state machine. It lost because a user who adds an allow rule while a run is halted or paused expects the rest of the run to use it. Reading the state machine again too lost because an edit could remove the station the run stands in. Saving one read of a small file is not worth losing that. For a recovery that meets a broken config, refusing it as an answer is refused lost, because the run would stay marked as running with nothing working on it, and could only be ended.

**Consequence:** The state machine is fixed when the run starts, and the runner settings are not. A mistake in the state machine, such as a wrong model name, can't be fixed inside the run, so the run has to be ended and started again. A config that is broken when the answer or retry comes refuses it with its problems, and the run stays where it is until the config is fixed. A config that is broken when a recovery comes pauses the run on a problem that holds the config's problems, so a retry can carry it on once the config is fixed. Both hold too when the run's state machine is no longer in the config.

**Scope:** `host/`, `engine/snapshot.ts`

**Date:** 2026-12-31

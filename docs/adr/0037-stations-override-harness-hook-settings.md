# ADR-0037: Stations override a harness hook's settings

**Decision:** A harness hook's settings MUST have their defaults where the global config defines the hook, and a station that lists the hook MAY override any of them except the moment it runs at and its command.

**Reason:** Two alternatives lost. Settings only on the definition would make a user copy a hook under a second name for each station that needs it slightly different, and the copies can drift apart. Settings only on the station would make every station that lists a hook repeat them. The moment and the command stay fixed because a hook that changes either is a different hook.

**Consequence:** An entry in a station's list is either a hook's name or an object holding the name and the changed settings, so the schema and the loader check both forms. A setting is checked where it is written, on the definition and on the station. A new harness hook setting has to be accepted in both places. What a hook does at a station can't be read from its definition alone.

**Scope:** the `harnessHooks` and `stations` sections, `engine/`

**Date:** 2026-12-28

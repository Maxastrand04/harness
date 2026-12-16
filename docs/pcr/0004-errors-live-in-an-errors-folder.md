# PCR-0004: Error classes live in their module's errors folder

**Decision:** Every error class MUST live in an `errors/` folder inside the top-level folder that owns it, such as `runner/errors/`, with one file per class.

**Reason:** Two alternatives lost. Declaring an error beside the code that throws it hides it in a file about something else. One `errors.ts` per top-level folder grows with every new error, and one file per class keeps each small and findable by name.

**Consequence:** Code that catches an error imports it from the owning folder's `errors/`. Two places predate this record and do not comply: `engine/errors.ts`, which holds all the engine's errors in one file, and `MissingFileError` in `host/host.ts`. They MUST be moved in a ticket of their own, never as a side change in another ticket's PR. A new error never joins them where they are.

**Date:** 2026-12-16

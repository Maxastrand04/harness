# PCR-0004: Error classes live in their module's errors folder

**Decision:** Every error class MUST live in an `errors/` folder inside the top-level folder that owns it, such as `runner/errors/`, with one file per class.

**Reason:** Two alternatives lost. Declaring an error beside the code that throws it hides it in a file about something else. One `errors.ts` per top-level folder grows with every new error, and one file per class keeps each small and findable by name.

**Consequence:** Code that catches an error imports it from the owning folder's `errors/`. One place predates this record and does not comply: `MissingFileError` in `host/host.ts`. It MUST be moved in a ticket of its own, never as a side change in another ticket's PR. A new error never joins it where it is.

**Date:** 2026-12-16

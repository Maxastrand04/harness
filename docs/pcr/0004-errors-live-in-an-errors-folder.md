# PCR-0004: Error classes live in their module's errors folder

**Decision:** Every error class MUST live in an `errors/` folder inside the top-level folder that owns it, such as `runner/errors/`, with one file per class.

**Reason:** Two alternatives lost. Declaring an error beside the code that throws it hides it in a file about something else. One `errors.ts` per top-level folder grows with every new error, and one file per class keeps each small and findable by name.

**Consequence:** Code that catches an error imports it from the owning folder's `errors/`. An error class declared anywhere else fails `test/errors.test.mts`.

**Date:** 2026-12-24

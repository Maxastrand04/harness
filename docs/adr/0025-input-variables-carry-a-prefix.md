# ADR-0025: Input variables carry the HARNESS_INPUT_ prefix

**Decision:** The environment variable the engine sets for a run's input MUST be named `HARNESS_INPUT_` followed by the input's name in capitals with each dash turned into an underscore.

**Reason:** Two alternatives lost. The same conversion with no prefix lets an input named `path` or `home` replace `PATH` or `HOME`, and then neither the validator command nor the station's session can find its programs. Using the input's name exactly as declared refuses names with a dash, such as `acceptance-command`, and still lets an input named `PATH` do the same damage.

**Consequence:** The config declares an input, and a run is started with it, under its plain name, such as `acceptance-command`. Only the text of a command or script that reads the value holds the long name, since the shell looks it up there. Two input names that differ only in case, or in a dash against an underscore, give one variable, so a machine declaring both is refused, and so is a name with any other character. Changing the prefix or the conversion breaks every command and script that reads an input.

**Scope:** `engine/`

**Date:** 2026-12-19

# ADR-0026: Validators read inputs from the environment only

**Decision:** A validator's command MUST read a run's input from its environment variable, and the config MUST NOT offer another way to refer to an input, such as a placeholder in the command or a key that names the input to run.

**Reason:** Two alternatives lost. A placeholder that the engine swaps for the value or the variable needs a syntax, escaping and quoting rules of its own, and the command a station reruns would no longer be the one in the config. A validator key that names the input holding the command would save some authors a line of shell, but `engine/command.ts` already runs a fixed command and one read from a variable the same way, so the key adds a form and its checks for nothing new.

**Consequence:** A command known when the config is written stands there as it is, such as `npm test`. A command that arrives with the run is reached through its variable, either in the command's own text or in a script the command names. The engine passes a command's text to the shell unchanged.

**Scope:** `engine/`

**Date:** 2026-12-19

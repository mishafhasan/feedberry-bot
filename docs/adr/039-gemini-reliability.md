# ADR-039: Digest quota admission and delivery recovery

**Status:** Implemented locally. Live rollout requires verified provider routes and container validation.

Gemini quotas apply at the project level. A route manifest declares the scope or scopes for a verified project and model. Legacy credentials use common conservative limits. SQLite admits a request only when every applicable quota scope and the current digest's attempt budget can afford it. Pacific calendar days and rolling request/token windows survive a restart. Provider quota hints can further restrict a scope.

A digest's story snapshot survives queue deferral. When AI capacity or the deadline runs out, validated summaries already in cache remain usable, and missing stories appear with their original headlines and links. Batching is opt-in above one article. Speech is optional and uses one voice route for the complete overview when feasible.

Telegram delivery stores the size-checked parts before sending. Confirmed message IDs allow a retry to skip acknowledged parts. Optional assets are saved next to the database while delivery is pending. If a process stops between a send and its durable acknowledgement, retrying that ambiguous part can duplicate it. A window is committed only after every part has returned an acknowledgement.

This amends the quota and key ordering behavior in ADR-033 and ADR-038 and the whole-window retry behavior in ADR-035. See the runbook for verification, backup and rollout instructions.

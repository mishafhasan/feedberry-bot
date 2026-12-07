# ADR-038: A Gemini rung is a model on one key, and every key is tried before the next model

**Status:** Accepted · 2026-12-07 · amends ADR-029 and ADR-033

## Context

ADR-033 gave each digest role a ladder of models, walked when a model answers 429/5xx, with a ledger
that skips a rung whose free-tier day or minute is spent. Quota is per **project**, and a project is
one API key, so a single key's 20 requests a day per model was the whole ceiling for the digest: a
busy Tamil day needs about 25 model calls (20 summaries, the script, the voice), and the run died with
`E.RATE_LIMIT` the moment the last rung of the last model was spent — with every other project the
operator owns still unused.

The ladder could not fix that on its own: `attempt` walked models, and the ledger was keyed by model
alone, so a rung blocked on the first key would have hidden the same model on a second key. The key
had to join the rung, not sit beside the ladder.

## Decision

- **A rung is `(key, model)`, and the walk is model-major.** For each model in the ladder, every key is
  tried before the next model starts. That is what the operator asks for: a second project is more of
  the *same* model, not a different one.
- **The ledger takes the key index.** `Ledger.spent/spend/block` carry `(model, keyIndex, …)`, so the
  day and minute buckets, the reserve and a provider 429 are all counted per project — the unit the
  provider actually meters.
- **No schema change.** `gemini_quota` still has one row per rung, keyed by a string: key 0 keeps the
  plain model id and later keys add `#<index>`. A one-key install keeps the counters it already has,
  and adding a second key later does not reset the first key's day.
- **`GEMINI_API_KEYS` is optional and additive.** `GEMINI_API_KEY` is the primary rung when it is set;
  the comma-separated list follows it, trimmed and deduped. Either variable alone enables the digest —
  the feature switch is "no key at all" — nothing an operator has already set is ignored, and a project
  listed twice is never asked twice.
- **A dead key is not benched on sight, only by its counters.** `attempt` spends before every request,
  so the ledger's own minute and day buckets stop a key that answers nothing useful after rpm/rpd
  attempts; only a 429 blocks it immediately. Benching on `API_KEY_INVALID` is the upgrade if a rotated
  key ever shows up in the logs.
- **Rungs are positional and append-only.** The row id follows the key's index, so appending a key is
  safe and reordering or removing one re-attributes the day's counters to another project.
- **A hang skips that model's other keys.** A timed-out call says nothing about a project's quota, and
  waiting the same 120 s once per key can eat the digest's 8-minute budget on the voice alone, so a
  timeout jumps to the next model. Every other failure — 429, 5xx, an unusable answer — still walks
  the keys before the model.
- **The error contract is unchanged.** `inputTooLong` still ends the ladder at once; any other coded
  failure moves to the next rung; the last rung's failure is rethrown as it is; every rung spent
  before a request still throws `Coded(E.RATE_LIMIT, 'every gemini model is spent')`.
- **A key never reaches the log.** Only its index does (`key`/`toKey` on `gemini_model_fallback`,
  `key` on `gemini_rung_spent`).

## Consequences

- The digest's capacity multiplies by the number of keys: eight default text models (the primary plus
  seven fallbacks) × *n* projects, and every combination is attempted before the run fails.
- A hang costs one timeout, not one per key, so the worst case of the voice ladder is unchanged by a
  second key. Every other failure still costs a request per key, which is the point of the feature.
- The ledger's rows are per key, so a two-key install no longer answers "how much of today is left?"
  with one number: read the row per model (key 0) and per `model#1` (the second project).
- One key is behaviourally identical to the old code: same rung order, same ledger rows, same final
  errors. Its logs gained `key`/`toKey` (and `key` on `gemini_rung_spent`) so a fallback names the
  project it is leaving.

## Evidence

- `test/unit/digest-gemini.test.ts`: a 429 on the first key retries the *same model* on the second
  before the fallback model (`models` = `[primary, primary]`, keys = `[key-a, key-b]`); every key of
  every model is attempted before the ladder gives up (`primary@a, primary@b, fallback@a, fallback@b`);
  a rung spent on key 0 still lets key 1 answer; a 503 still walks the keys; a *hang* goes straight to
  the next model (`[primary, fallback]`), so the 120 s is not paid per key.
- `test/unit/digest-quota.test.ts`: the first project's spent day does not hide the model on the
  second, while the day, minute and reserve buckets still hold per rung.
- `test/unit/config.test.ts`: `GEMINI_API_KEYS` alone enables the digest, the singular key stays
  primary, and a duplicate is dropped.
- `npx tsc --noEmit`: exit 0. `npm test`: 643/643 pass. `npm run build`: exit 0.
- Probe on the real API (`tmp/probe-gemini-keys.ts`, an invalid second key so every cross-key step
  shows): `[model@key0 404, model@key1 400, fallback@key0 200]` — the same model was asked of the
  second project before the fallback model was reached; with the keys swapped,
  `[model@key0(invalid) 400, model@key1 200]` — a bad key falls through to the good one for the same
  model. Both answered `OK` from the live key.

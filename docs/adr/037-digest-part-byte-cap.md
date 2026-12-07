# ADR-037: A digest part is bounded by the API's 32 768-byte text cap, which truncates instead of refusing

**Status:** Accepted · 2026-12-07 · amends ADR-034 and ADR-035

## Context

The 4 Dec digest arrived as two messages and the first one stopped mid-sentence. Its reader saw
"Daily Digest · Part 2/2" starting at story 20 while Part 1 held stories 1 to 13 and cut inside
story 13's summary: six summaries and one tail were in neither message, and nothing was logged —
`digest_parts_sent` reported both parts sent, no part was refused, and the pre-flight guard in
ADR-035 never fired.

The renderer was not at fault. `pack` closes a part only *between* pieces, and the 18 stories it put
in Part 1 weighed `{chars: 22 243, htmlChars: 29 052, bytes: 63 010}` — inside all three budgets
ADR-034 set (30 000 chars, 30 000 HTML, 64 000 bytes). The loss was the transport's, and the budgets
measured the wrong thing:

- **The API accepts an oversized part and then drops its tail.** On the real API, 63 492 bytes of
  Tamil answered `200 OK` with two blocks, and the message that came back carried 13 250 characters
  — 35 004 bytes. Sent again at 36 000 bytes it came back at exactly the same 35 004; sent at
  34 500 it came back whole. Nothing in the reply says so: the surplus is simply gone, and the cut
  lands mid-word. This is the byte unit only — an over-long *character* count still refuses with
  `RICH_MESSAGE_TEXT_TOO_LONG` (ADR-033), which is why `MAX_PART_CHARS` stays where it is.
- **That cut is the reported symptom, to the character.** The delivered Part 1 stops at 13 052
  visible characters against a renderer that had planned 19 stories for it.
- **The unit is UTF-8, and the documented figure is the honest one.** The Bot API's Rich Message
  Limits say "up to **32768 UTF-8 characters** in the rich message text"; 30 000 ASCII characters
  (30 000 bytes) came back whole, 12 398 Tamil characters (32 778 bytes) came back whole, and a
  3-byte-script part only survives to about 35 000 bytes. `MAX_PART_BYTES = 64 000` (ADR-034) let a
  Tamil part reach twice the cap, so every busy Tamil day shipped one truncated message.
- **`MAX_PART_CHARS = 30 000` cannot catch it.** It counts visible characters, and Tamil is three
  bytes each: the character budget is satisfied at 90 000 bytes. ADR-034 set the byte budget for
  exactly this reason and then set it to a figure the API never accepted in one piece.

## Decision

- **`MAX_PART_BYTES = 32 000`**, the documented cap less a margin, enforced by the same
  `partSize` / `overBudget` pair the pre-flight guard and the packer already read. Nothing else in
  the packer changes: the boundary rule, the piece sizes and the char/HTML budgets stay as they are.
- **ASCII content costs nothing.** English markup and English text are both one byte a character, so
  30 000 visible characters are under 30 000 bytes and `MAX_PART_CHARS` / `MAX_PART_HTML` bind first:
  a plain English digest keeps its message count. An English digest full of emoji or accented feed
  titles is not ASCII; it now exercises the byte budget and may gain a part, which is the correct
  answer for it.
- **A busy Tamil day gains one or two messages** — 20 maximal summaries at ~6 KB each are five
  parts instead of two — and every story reaches the reader.
- **The pre-flight guard is now the backstop that ADR-035 claimed.** A part that cannot fit any
  longer fails the run loudly with `digest_parts_over_budget` instead of being truncated in silence.

## Consequences

- A part is measurable against the unit that actually truncates. `digest_part_failed` and
  `digest_parts_over_budget` keep reporting `chars`, `htmlChars` and `bytes`, so the next refusal —
  or the next silent cut — names its unit.
- The single piece `pack` cannot split is bounded by what it actually pays for: an href is admitted
  by its *escaped* length, because `&` grows fivefold in the payload, so a story carrying two links
  can no longer weigh 20 KB of them. A worst-case story (every clamp maxed, both links) renders to
  under 20 KB, well inside one part, and a unit test pins it.
- The evidence for the ceiling is the API's own answer, not a probe constant: an oversized payload
  answers 200 and loses its tail, which is why nothing in the log ever named this bug.

## Evidence

- Probe on the real Bot API, this repo (`tmp/probe-rich-*.mjs`): a Tamil run of 29 998 bytes and one
  of 34 500 bytes came back whole; one of 35 999 bytes came back as 13 250 characters / 35 004
  bytes; one of 63 492 bytes came back at the same 35 004. A digest part rendered by the real
  `renderDigest` (18 stories, `{chars: 22 243, htmlChars: 29 052, bytes: 63 010}`) was accepted and
  came back cut at 13 250 characters — the reader's Part 1 cut at 13 052.
- After the change, the same evidence shape (20 Tamil stories, 3 photos each) renders as three parts
  of `{chars: 9 901, htmlChars: 12 890, bytes: 27 988}`, `{… 28 072}` and `{… 15 627}`, and every part
  sent through the real API came back with its *last* story present (`tmp/probe-digest-real-shape.ts`, the
  maximal shape: five parts, likewise whole).
- The delivered evidence is `tmp/daily_diget_message.txt`: Part 1 ends inside story 13's summary,
  Part 2 opens at story 20 and carries the footer.
- `npx tsc --noEmit`: exit 0, `npm run build`: exit 0. `npm test`: 636/636 pass.
- The tests that pin it: `digest-render` "Tamil parts stay under the 32 768-byte text cap, which
  Telegram truncates at" (asserts the literal 32 768 figure, not the budget being tested, so a
  reverted constant fails it) and "the worst single story the clamps allow still fits one part"
  (red without the escaped-href rule).

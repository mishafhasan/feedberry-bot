# FeedBerry runbook

ARCHITECTURE §13.3, made concrete. Primary host: Oracle Cloud Always Free A1 (2 OCPU / 12 GB / 200 GB,
ADR-017). Fallback: any home mini-PC or Raspberry Pi 5 with ≥ 2 GB.

## 1. First start

```bash
git clone <this repo> && cd feedberry-bot
cp .env.example .env
#   BOT_TOKEN=...          from @BotFather
#   ADMIN_CHAT_ID=...      your numeric Telegram id
#   RSSHUB_BASE=http://rsshub:1200
#   GEMINI_API_KEY=...     optional: turns the daily digest on (ADR-029)
#   GEMINI_API_KEYS=...    optional: more free-tier projects for the same digest (ADR-038)
docker compose up -d
docker compose logs -f bot     # wait for {"code":"polling_started"}
```

Then, from the admin account:

1. DM the bot `/status` — it answers only the `ADMIN_CHAT_ID`.
2. Add one source of each kind you actually need; the per-platform reality is ARCHITECTURE §10.
3. Confirm a post arrives in the chosen chat, then check `/status` again for `1 fetches ok`.
4. With a Gemini key: open `🫐 Daily AI Summary` on the main menu, pick the chat, sources, language
   and hour, then turn it on. Without the key the button is hidden and no `digest` job exists.

## 2. Day-to-day

| Task | Command |
|---|---|
| Logs | `docker compose logs -f bot` (JSON lines, tokens/cookies redacted) |
| Health | `/status` in Telegram; `docker compose ps` for container state |
| Restart | `docker compose restart bot` |
| Update | `git pull && docker compose build bot && docker compose up -d` |
| Digest state | `docker compose logs bot \| grep -E 'digest_sent\|digest_item_fallback\|digest_audio_failed\|digest_audio_split\|gemini_model_fallback\|gemini_rung_spent\|digest_language_mixed\|digest_part_over_budget\|telegraph_flood_wait\|digest_page'` |
| RSSHub credentials (only if you ever add instance tokens) | edit `.env`, `docker compose up -d --force-recreate rsshub` — the bot needs no restart |
| Home proxy | Repeat the RSSHub container IP test and Meta/native-RSS checks in [HOME_PROXY_GUIDE.md](HOME_PROXY_GUIDE.md) |

Idle cost is one long-poll request per 25 s plus a 30 s tick; nothing else runs while no source is due.

## 3. Backup

Nightly, off the box (cron on the host):

```bash
mkdir -p backups
sqlite3 data/bot.db ".backup 'backups/bot-$(date +%F).db'"
rclone copy backups/bot-$(date +%F).db remote:feedberry-backups/
find backups -name 'bot-*.db' -mtime +14 -delete
```

`sqlite3 .backup` is safe while the bot runs (it copies a consistent snapshot).

## 4. Restore drill (run it once, on purpose)

```bash
docker compose stop bot
cp backups/bot-YYYY-MM-DD.db data/bot.db
docker compose start bot
# now: /status must report the same source and chat counts as before the restore
```

A restore is a file copy; there is no migration step to forget. `PRAGMA user_version` in the file
records the schema version, and the bot migrates an old file to the current version on boot (v7: the
digest's three tables plus `posts.telegraph_url`). Everything the digest owns — `digests`,
`digest_sources`, `post_summaries` and the cached Instant View links — lives inside `bot.db`; there is
no second file to back up.

The same drill runs in CI without Docker: `test/integration/m9.test.ts` takes a `VACUUM INTO`
snapshot of a live database, copies it back and asserts the schema version and the row counts.

## 5. Oracle caveats (primary host)

- **Capacity errors at create time are normal** for the free A1 shape. Retry in another availability
  domain or at a quieter hour; nothing in this stack depends on it.
- **Idle instances may be reclaimed** (< 20 % CPU, < 20 % network, < 20 % memory over 7 days) — this
  bot is exactly that profile. Mitigation is the nightly off-box backup plus a rebuild from compose in
  ~10 minutes.
- **Datacenter IPs are throttled sooner** by the platforms in §10. Expect more `E_RATE_LIMIT` and
  `E_COOKIE_REQUIRED` events than a home connection would produce. For public Meta feeds, the optional
  [home proxy](HOME_PROXY_GUIDE.md) gives RSSHub residential egress without exposing port `8888`.
- A home Pi is the documented fallback: same compose file, same `.env`, copy `data/bot.db`.

## 6. Security posture (verify after every upgrade)

- No per-user credentials are stored: there is no `secrets` table and no `auth_ref` column (ADR-017).
  Optional operator credentials live in `.env`; Meta cookies and `HOME_PROXY_URI` are RSSHub-only, while
  `TWITTER_AUTH_TOKEN` also serves bot media extraction. Login-only sources are refused at add time with
  `E_COOKIE_REQUIRED`.
- `grep -r "secrets\|auth_ref" src/` must return nothing.
- The bot token never reaches the DB or the logs; `src/obs/log.ts` redacts `bot<id>:<token>`, `Cookie:`
  headers, `access_key=` and the `x-goog-api-key` header.
- Quotas: `MAX_SOURCES_PER_USER` (250), `MAX_CHATS_PER_USER` (20), `MAX_DOWNLOADS_PER_DAY` (300).
- A `403` at delivery demotes the chat (`chats.can_post = 0`) instead of retrying forever.
- Retention: posts `MAX_SOURCE_AGE_DAYS` (30), events 30 days, run by the daily `cleanup` job.
- Instant View: set `TELEGRAPH_TOKEN` to pin one Telegra.ph account. Left empty, the bot creates an
  account once and writes `telegraph-token.txt` next to `bot.db`. That token is the bot's own
  publishing credential, not a user login; delete the file to rotate it.

## 7. Platform smoke (operator only)

The agent never runs these; the operator does, once per release, with real links:

| Check | Expected |
|---|---|
| Snapchat single link | Download Mode returns the media (`E_NO_FEED` for a profile) |
| Pinterest `/ideas/…` | `E_PROFILE_ONLY` at add time |
| Instagram profile on a datacenter IP | either S4, `E_COOKIE_REQUIRED` (login wall) or `E_FEED_DOWN` (the route took over 60 s or RSSHub answered 5xx); `check_failed`/`job_retry` log the cause |
| YouTube 4-minute video | thumbnail + link, no upload |
| YouTube link in Download Mode (`watch?v=`, `youtu.be`, `/shorts/`) | the media uploads; never "That link isn't a supported source" — that answer means the post adapter was given a video |
| YouTube channel add | S18 asks Videos / Shorts / Posts before any fetch; the S4 preview shows only the picked kinds, and the card in My Sources prints `receiving: …` |
| YouTube channel with Posts picked | one extra page GET per check; a delivered community post arrives with its words and photos, and its own `/post/…` link |
| YouTube channel whose uploads feed is 404, Posts picked only | the add still succeeds from the Posts tab alone; nothing about the uploads feed is requested |
| YouTube `@handle` add while `feeds/videos.xml` 404s | the add still succeeds through the RSSHub route; `youtube_feed_fallback` in the log names the refused native feed, and `sources.feed_url` stays NULL so the next check retries native |
| YouTube community post `/post/…` | the post's words and album, caption headed by the channel title, plus an `➕ @handle` button offering the channel feed |
| YouTube post that was deleted | `E_NO_FEED`, not `E_NO_MEDIA` — there is no cobalt fallback for a post |
| Threads post link | the whole thread (root + sub-posts) in one message; a shell page falls back to cobalt |
| One Wired/TechCrunch link | the `👇🏼👇🏼👇🏼` row is a `telegra.ph` link, and Instant View opens under the post |

## 8. Diagnosing `E_FEED_DOWN` on an Instagram add

Every Instagram add runs through RSSHub (`/instagram/user/<name>`), so `E_FEED_DOWN` is a timeout or
RSSHub's 5xx — never a cobalt failure: a `/reel/` link only offers "Add source" after cobalt named the
poster, so cobalt already reached Instagram when the error appears.

1. **Read the cause.** `docker compose logs bot | grep -E 'check_failed|job_retry' | tail`
   `aborted due to timeout` → step 2. `feed replied 5xx` → step 3. `fetch failed`/`ENOTFOUND` → step 4.
2. **Time the route from the bot.**
   `docker compose exec bot node -e "const t=Date.now();fetch('http://rsshub:1200/instagram/user/evolving.ai').then(async r=>console.log(r.status,Date.now()-t,'ms',(await r.text()).length)).catch(e=>console.log('ERR',e.message,Date.now()-t,'ms'))"`
   A 200 under 60 s means the route is fine and the wait was the bot's cap.
3. **5xx is the route, not the bot.** `docker compose logs rsshub | tail -40`. For repeated datacenter-IP
   blocks, use the private [home proxy](HOME_PROXY_GUIDE.md); it is the preferred fix for public pages.
   If a route genuinely requires a login, use only a dedicated secondary `INSTAGRAM_COOKIE` in `.env`
   (`sessionid=…; ds_user_id=…`) and recreate **RSSHub only**. Compose clears the cookie from the bot,
   which continues to make its own post/media requests directly from Oracle.
4. **DNS and egress.** `docker compose exec bot getent hosts rsshub` must resolve; the RSSHub
   container's egress IP is what Instagram throttles, and RSSHub's healthcheck only proves `/` answers.
5. **Clear the cache before retrying.** RSSHub holds a route for `CACHE_EXPIRE` (300 s), so
   `docker compose restart rsshub` is what makes the next attempt a cold one.

## 9. Two operator-only escape hatches

- **`t.me/iv?url=…&rhash=…`** works only for domains you own and have an approved Instant View
template for (OQ-13). The bot never uses it: every article becomes a Telegra.ph page instead.
- **Tier 3 anti-bot** (RSSHub's `chromium-bundled` image) is a per-host choice, not a code path.
  Swap the image in `docker-compose.yml` if a SPA-only route you need stops working; expect
  ~300–600 MB of RSS (ADR-011). The default image deliberately ships without Chromium.

## 10. Daily digest checks (ADR-029)

One rich message a day, at the hour the owner picked, built from the posts of the owner's RSS/blog
sources in the last 24 h. It is extra: per-post delivery is unchanged. Full behaviour: ADR-029.

**What a healthy run logs** (one JSON line each):

| Code | Meaning |
|---|---|
| `digest_sent` | the message went out: `{posts, parts, images, audioSec}` |
| `digest_page` | a Telegraph page was published for a story that had none; it is stored on the post |
| `digest_item_fallback` | one summary failed twice; the feed's own words shipped |
| `digest_audio_failed` | the script or voice failed; the digest shipped without a player (`code`, `chars`, `calls`) |
| `gemini_model_fallback` | a rung was over quota or erroring; the next rung answered — the same model on the next key (`key` → `toKey`) before the next model (`to`), except after a timeout, which skips to the next model (ADR-038) |
| `gemini_rung_spent` | a rung's day or minute (`model`, `key`) was already spent; it was skipped without a request (ADR-033/ADR-038) |
| `digest_language_mixed` | a summary came back in the wrong script twice; it shipped as written |
| `digest_script_language_mixed` | the spoken script did the same; the voice read it as written |
| `digest_audio_split` | a TTS piece was refused and retried at half its size |
| `digest_part_over_budget` | a part exceeded the render budget; Telegram would refuse it (a bug, not a state) |
| `telegraph_flood_wait` | Telegra.ph asked the bot to wait; the client waited and retried |

**Digest did not arrive at its hour:**

1. `docker compose logs bot | grep digest` — no `digest_sent` and no error means the job has not run.
2. `/status`: a large queued count means the worker is busy; the digest job has priority `scheduled`.
3. Confirm the digest is on and has a source: the settings screen shows `Status: On` and `Sources: n`.
   Turning the last source off switches the digest off on purpose.
4. Free-tier Gemini keys are per-model: 5–15 requests a minute and 10–500 a day depending on the rung,
   and the ledger in `gemini_quota` skips a spent rung instead of earning a 429 (ADR-033). A busy day
   shows `gemini_rung_spent` and `gemini_model_fallback` and still ships; only when every rung is spent
   does the job wait on the rate-limit ladder. A paid key removes the provider's limits; the local caps
   in `FREE_TIER` stay (about 1 160 text and 40 voice calls a day), far above this bot's need.
5. `FLOOD_WAIT_525` in the log is Telegra.ph blocking the IP for ~9 minutes after ~40 rapid page
   writes. Pages are cached per post (`posts.telegraph_url`), so this is a first-run cost on a large
   backlog; the affected “Also today” entries keep their post URL until a later run.

There is no send-now button and no `/digest` command: the digest runs at its hour, and the hour can be
changed on the settings screen at any time.

## Gemini reliability rollout

Verify model availability, endpoints, project ownership and shared quota scopes in AI Studio. Use
GEMINI_ROUTES_JSON for explicitly verified routes. Its keyEnv field names a separate environment
variable containing the credential. Scope IDs are stable within a project. Two credentials for a
single project and shared quota must declare the same scope ID and limits. Without a manifest,
the existing credentials share conservative text and speech budgets. Quota days use Pacific midnight.

Start with DIGEST_BATCH_SIZE=1 and confirm headline delivery on a separate destination before
increasing to 3. Compare English and Tamil results against the single-item baseline before using 5.
Inspect /status for rolling request/token use and pending delivery parts. Use the structured
gemini_model_fallback, digest_item_fallback, digest_part_ack_uncertain and digest_sent events to
diagnose degraded runs. The ledger cannot observe requests made outside this bot.

Keep bot.db and the digest-assets directory under the database parent when backing up an active
delivery. The stored part plan can remove optional media if an asset is missing. A part with a
confirmed Telegram message ID is skipped. A crash between sending and saving the acknowledgement
can still result in one duplicate. If AI capacity or credentials need maintenance, set
DIGEST_AI_ENABLED=false to keep configured headline digests running. Set DIGEST_AUDIO_ENABLED=false
to disable speech independently. Preserve quota state on restart and restore.

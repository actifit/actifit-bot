# CLAUDE.md — actifit-bot

Guidance for Claude Code when working in this repo.

## Repo basics

- Node/Express backend serving `api2.actifit.io`. Native MongoDB driver
  (`db.collection(...)`, dependency-injected `db`), dhive/hive-js. Node 22.
- **No CI.** `master` auto-deploys to 2 servers (api + api2) via GitHub Actions.
  Heroku no longer runs this code: since 2026-10-22 the `actifitbot` Heroku app
  runs only the pass-through proxy (repo `actifitbot-heroku-proxy`, no secrets, no
  DB) that forwards old app builds to api/api2. Never merge to `master` without
  explicit user confirmation.
- Mongo connection is read from `config.json` (gitignored): `app.js` uses
  `config.testing ? config.mongo_local : config.mongo_uri`, db `config.db_name`.
  In production `testing: false` → `mongo_uri` is the live DB.
- Modules must be **load-time-safe** (no config/Firebase access at `require`).

## Arena / Challenge Engine ("The Arena")

Chain-first shared backend consumed by web/Android/iOS. Clients broadcast
`actifit_arena` Hive `custom_json` ops signed by their own key; the tailer
indexes them into Mongo. **Hive is the system of record; the DB is a
materialized index.** Merits are intentionally OFF-chain (non-transferable).

Compliance invariants I1–I7 are enforced in code + `tests/compliance.test.js`
(no fee entry, pool funding sponsor/DHF/treasury only, non-transferable Merits,
skill/goal scoring, etc.). **No gambling / wagering / user-staked pots / paid
random crates.** Do not weaken these.

### Default contests are on-chain (resolved 2026-09-23)

The six `def_*` default contests were first seeded **index-only** (2026-08-27,
synthetic `seed_<id>` trx ids, nothing on Hive). That was fixed on 2026-09-23 via
Path B in `docs/arena-launch-runbook.md`: the index-only rows were deleted, the six
ops were broadcast signed by @actifit (blocks 110164368-110164374), and the tailer
indexed them with real `trx_id`/`block_num`. Recurring instances now roll forward
on-chain as `def_<name>@<date>` with `parent_id` set.

Do **not** run `scripts/seed_arena_contests.js` against the live DB again: it writes
index-only rows, and `indexArenaOp` rejects a `challenge_create` for an existing id
(it never overwrites provenance), so a stray seed would block the real op.

### Routine challenges: self-reported check-ins (Trello #184/#186/#187)

Scoring metric `routine_completion` (mobility/strength routines, ~no steps) is
scored from `routine_completions`, not `verified_posts`. A participant checks in
by broadcasting `actifit_arena` op `{ op: 'checkin', v: 1, challenge_id }`; the
tailer records ONE completion per UTC day, using the SIGNER as the participant
and the BLOCK time as the check-in time (never a client value). The app reads
`GET /arena/challenges/:id/checkins/:user` for feedback. The source is
**self-reported**, so it never pays AFIT: ingest rejects `rewards.afit > 0` on
it and settlement zeroes AFIT for it (badge-only, until a verified
completion source exists). Do not weaken this. On a routine challenge
`scoring.threshold` is the minimum number of completed days to earn the badge
(e.g. 10 of 14); `badge_rule: 'all'` gives it to every finisher.

Settlement of a routine challenge **waits for the tailer**: it is only scored
once `arena_tailer_state.cursor.block_time` is past `window.end`, so a last-day
check-in still in the tailer's backlog is never missed. If the tailer is down,
routine challenges stay unsettled (resolve summary `awaitingTailer` > 0, logged
"waits for the tailer") and settle on the first sweep after it catches up — not
a failure, and nothing to repair by hand. A check-in indexed after a challenge
is resolved is refused (only a held op replayed late can hit this).

### Arena notifications

`arena_notify.js` sends results (`arena_results`) and closing-soon reminders
(`arena_closing`) through `utils.sendNotification` (inbox + FCM), category `arena`.
Only official, public challenges are named in the text (user titles would be a
phishing vector, and the inbox is readable without login). On by default inside
`arena_jobs_enabled`; to stop it set `arena_notify_enabled: false` in **api2's**
config.json and `pm2 restart app` (never `pm2 delete` + start by hand — that drops
`BOT_THREAD` and stops settlement).

Routine (check-in) challenges get two more, from the aggregation tick: `arena_enrolled`
("You're in ...", once per user and challenge, to players carried in by the official
`enroll` op, not to those who joined by their own op: participant rows carry `via`)
and `arena_checkin` (a daily reminder from `arena_checkin_reminder_hour` UTC, default 18,
to who has not checked in on a day that counts, only while the badge threshold is still
reachable). Both are deduped in `arena_notify_marks` (unique kind+challenge+user+day),
so a restart never repeats one.

### Arena Spotlight (`arena_spotlight.js`)

After a qualifying round settles — every OFFICIAL, public, individual round of any metric
except daily ones (recurrence 'Daily' or a window <= 1 day; `arena_spotlight_metrics` can
restrict metrics; community/user rounds stay out via `arena_spotlight_official_only`) —
the resolve tick draws W = min(`arena_spotlight_max_winners` (10), max(1,
ceil(finishers * `arena_spotlight_winners_per_5` (2) / 5))) of that round's FINISHERS
(same rule as the finisher badge: routine score >= `scoring.threshold`, otherwise
score > 0), minus `arena_test_accounts`, `arena_spotlight_exclude`, the official
account, active `banned_accounts` and the phishing blacklist (frozen into the round's
doc, so the published list is reproducible). Seed = sha256(<id of the first irreversible
block with timestamp >= window.end> + ':' + challenge_id); order = finishers sorted by
sha256(seed + ':' + username). W is stored per draw (`winner_rule`). Never change the
draw (block, seed, finishers, order, W) without bumping `ALGORITHM_VERSION` (now v2; v1
draws keep their fixed 3 and v1 post selection, but are voted at the CURRENT
`arena_spotlight_vote_weight`). The version guards draw reproducibility; widening which
reply a winner may be voted on (as the any-app fallback did) keeps v2.
@actifit votes `arena_spotlight_vote_weight` (default 3000 = 30%) ONLY on a short thread
reply: a reply directly under an ecency.waves / peak.snaps / leothreads container. Never a
top-level post (Actifit reports are already voted by @actifit). Replies made from the
Actifit app/site (json_metadata.app 'actifit' or 'actifit/*') come first: newest tagged
arena.round_id = this round, else the newest UNTAGGED one since the round started (and
< 7 days old), then one tagged with another round unless that round's spotlight is
unfinished and this user is still an open candidate there. Only once the winner has
waited `arena_spotlight_any_app_after_hours` (24) does a reply from another app count, and
only from `arena_spotlight_fallback_apps` (ecency, peakd, inleo, leothreads, hiveblog,
hive.blog), at most 1000 chars, not matching `arena_spotlight_fallback_deny` (auto-post
wordings: Advent doors, daily rewards, game reports), and never while part of the
history is unreadable. One reply never serves two rounds. It must pass `qualityCheck`: the
app/site prefill ("<head n/total> ✅ <routine> — <join me>: actifit.io/arena #actifit
#actifitarena", any locale) is removed STRUCTURALLY, only where that tail follows, so an
unedited prefill always fails while user text around it (and a ✅ of their own) counts;
keep that in step with the web `utils/arenaShare.js` and Android `ArenaShare.java`
formats. Then links, mentions, hashtags and emoji go and letter runs collapse; lorem
ipsum and generic-only comments fail; Han/Thai need 12 characters, Hangul/kana 8, other
text 20 letters and 5 real words; Latin/Cyrillic text is checked for keyboard mash, Latin
also for vowel-less words and implausible letter pairs (thresholds in
`arena_spotlight_quality`). It must also allow
votes, pay out more than 13h from now (Hive's 12h upvote lockout) and not be voted yet. A
permanent vote error or 3 failures drops that reply and the winner picks again. Nothing
for 48h = skipped, next finisher in order. A winner who starts waiting gets ONE "You've been drawn"
notice (type `arena_spotlight`, inbox + push via the arena notifier, link
`actifit.io/arena/<round>?spotlight=1`, where the site shows the thread composer); a failed
lookup never sends it. Votes wait for RC >= `arena_spotlight_min_rc_pct`
and voting mana >= `arena_spotlight_min_vp_pct` (default 70). Then one Ecency Wave and one
InLeo Thread from @actifit. Never mention Steem or amounts in that text. The text names
the block number (full id in json_metadata/API), lists as many @names as fit and then
"+N more", and stays <= 240 chars.
One doc per round in `arena_spotlight` (unique challenge_id), created as soon as the
resolution exists (`pending_settle`) and advanced once `settle_trx` lands; the lookback
only bounds first-enable backfill. Every step claims before acting and resumes, so
restarts never redraw, re-vote or re-post; each sweep is time-boxed (10 min). Public reads:
`GET /arena/spotlight/latest`, `GET /arena/spotlight/:challengeId` (include `winner_rule`).
**Deploy note (v2):** if api2's config.json was copied from the v1 example, remove
`arena_spotlight_metrics` (or set it to null; the v1 routine-only list would block other
rounds) and set `arena_spotlight_vote_weight` to 3000 (v1 had 5000).
OFF by default: `arena_spotlight_enabled: true` on **api2** (needs `posting_key`,
`arena_jobs_enabled`) and `pm2 restart app`. This intentionally overrides the old
"curation never votes challenge participants" rule, for spotlight winners only.

## Earned free-signup links (`earned_signups.js`)

A user claims 5 single-use signup codes (delegation + signup reward) for friends:
`POST /claimFreeSignupAccounts/:user`, `GET /claimableFreeAccounts/:user`,
`GET /myFreeSignupLinks/` and `GET /lastSignupClaimed/:user`, all session-only (checkHdrs +
keyRotationGate, and the session must be the account). Never count from request parameters.

Claim rules: signups and promo codes on in the `signup_with_keys` settings doc; not banned
or phishing-listed; Hive account at least `earned_signups_min_account_age_days` (90) old
(fails closed when the chain lookup fails); not itself created with a promo code
(`signup_transactions` promo_used/promo_code); one batch per rolling 30 days; MORE than 5
reports rewarded strictly after the later of the last claim and
`earned_signups_recent_days` (60) ago; no unused, unexpired earned code still held. The
claim takes a per-user lock in `earned_signup_claims` (_id = user) atomically, so
concurrent claims make one batch; `last_signups_claimed` is history only. A lock that is
over 10 minutes old with no code written (a crash between lock and insert) is recovered
on the next claim, counting reports from the claim before it (`previous_claim`); support
can also delete that user's lock doc by hand. A claim re-checks its lock after writing its
codes and withdraws them if a recovery took the lock over meanwhile (a stalled insert), and
keeps the lock when a failed claim's codes could not be removed. An account counts as
promo-created from `signup_transactions` OR a created promo `signup_claims` row.

Codes (`source: 'earned'`) expire after 30 days and carry `signup_reward_amount` =
`earned_signups_signup_afit` (20), never the promo maximum. At redemption
(`createRedemptionGuard`, injected into signup_with_keys.js as `deps.earned`) an earned
code is refused while `earned_signups_enabled` is off or its owner is banned /
phishing-listed, and is capped per UTC day overall (`earned_signups_daily_cap`, 5) and per
owner (`earned_signups_owner_daily_cap`, 2) by atomic counters in `earned_signup_caps`,
separately from the moderators' `promo_daily_cap`. Unless the code carries the referrer
reward (`earned_signups_referrer_reward`, default false), the owner is NOT recorded as the
new account's `referrer` (no referral share), only as `earned_code_owner`.

Codes from the retired route (`assigned_user` set, no `source`) are never redeemed and
never block a claim; `scripts/earned_signups_legacy_codes.js` reports them (`--neutralise`
sets their entries to 0). A hand-made partner code assigned to a user must carry a
`source` (e.g. 'partner') or it is treated as one of those. Moderator codes carry
`source: 'moderator'` and no `assigned_user`.

OFF by default: `earned_signups_enabled: true` on api AND api2 (plus `promo_enabled` in the
settings doc) and `pm2 restart app`. For the per-user report count, an index
`token_transactions {user: 1, reward_activity: 1, date: 1}` should exist (not created
automatically: large collection).

## Promo-code limits and campaign codes (`signup_with_keys.js`, `promo_campaigns.js`)

Promo submits (never paid ones) pass these checks before an entry is taken (settings doc
`signup_with_keys`):
- reCAPTCHA, only for campaign codes (`source: 'campaign'`) and codes with
  `captcha_required: true`; `promo_captcha_required: false` turns it off everywhere. Body field
  `captcha_token`, a reCAPTCHA v3 token (action 'signup') verified server-side with
  `captchaVerifyUrl`/`captchaVerifySecret` (`recaptcha.js`, shared with /verifyLoginCaptcha).
  Score must be >= `promo_captcha_min_score` (0.5) and the token's hostname in config
  `captcha_hostnames` (default actifit.io, www.actifit.io; add staging/test hosts there, and
  Google's test keys report `testkey.google.com`). Fails CLOSED: no token
  `captcha_required`, rejected / low score / no score / other action / other hostname /
  browser-error `captcha_failed`, Google unreachable `captcha_unavailable` (retryable). Refusals
  count in their own per-IP bucket `promo_captcha_fail:*` (20/h, then that IP's captcha-checked
  submits answer `rate_limited`), never in the wrong-code locks (`promo_fail*`), so they cannot
  stop app codes or all promo signups. An unknown code is still plain `promo_invalid` (and a
  counted miss), and so is a used-up or expired code (a retired earned code answers the same but
  is not counted as a guess): the code is looked up with the
  same filter as the claim (lowest _id first), before any captcha or slot. Checked once per
  held entry. A missing captchaVerifyUrl/Secret is logged once
  at startup. Moderator, earned and partner codes need
  no captcha: the Android/iOS apps cannot run reCAPTCHA and keep redeeming them; campaign
  codes are web-only by design.
- `promo_per_ip_daily` (3), campaign codes only (app users often share a carrier IP): signups
  per client IP (`clientIpKey`) in a rolling 24h, hourly counters `promo_ip:*` in
  `signup_rate_limits` (`promo_ip_limit`).
- a code's own optional `daily_cap` (any code): signups per UTC day for that code, counters
  `promo_code_day:*` reserved before the entry (`promo_daily_limit`, retry_after = until UTC
  midnight). Give every campaign code a `daily_cap`; without one it is bounded only by its
  `entries`.
- `promo_per_ip_total` (3), campaign codes only: signups per client IP over the code's whole life,
  counter `promo_code_ip:<code id>:<ip>` (`promo_ip_total`, not retryable).
- `paused: true` on a code: no signups, answered `promo_paused` (not a wrong guess).
- the campaign watcher must have finished a pass in the last hour, else `promo_paused`
  (`promo_watch_required: false` turns that off).
An ended or used-up campaign code answers `promo_invalid` without counting as a wrong guess.
Slots are given back with the entry when nothing was broadcast or anything fails before the
claim holds them. The claim keeps `promo_code`, `promo_campaign` and `promo_ip` (server-side
only, abuse checks; never in a public route). The global `promo_daily_cap` (10) is the
moderators' cap: earned and campaign codes are counted separately (their own limits), so it need
not be raised for a campaign. A promo code with `signup_reward: false` records 0 AFIT. The claim
gets `delegated: true` only when the delegation call reports success.

Campaign codes: `{code, source: 'campaign', campaign: '<name>', entries, daily_cap, expires_at,
signup_reward: false, referrer_reward: false, delegation: true}`, no `assigned_user` (no
referrer). `promo_campaign` is stored on the claim and in `signup_transactions` (only from the
internal signup path, never from a client query). Success replies carry `event_id` (= claim id).
- Meta CAPI (campaign codes only, and only when the submit body carries `meta_consent: '1'`,
  which the site sends when the visitor accepted cookies): `CompleteRegistration` with that
  `event_id` (server-side only: the site's pixel sends no signup event), custom_data promo_code/campaign, user agent and `fbp`/`fbc` from the body, no
  email/IP. OFF unless `meta_capi_token` and `meta_pixel_id` are in config.json (optional
  `meta_capi_graph_version`, `meta_capi_test_event_code`). Fire and forget, 5s timeout, the
  token is never logged.
- JoinChallenge (CAPI custom event, server-side because the site's pixel runs only for
  logged-out visitors): with that consent, the signup keeps `promo_capi` {user_agent, fbp, fbc}
  on the claim (no IP, no email). When the arena tailer indexes a NEW `join` op
  (`indexArenaOp` opts.`onJoined`, fire and forget) by such an account within 30 days of its
  signup (and the block time is under 7 days old, Meta's limit), one `JoinChallenge` goes out:
  event_id = a random id (never the trx_id: it is public and names the account), event_time =
  block time, custom_data {challenge_id, campaign}.
  Once per account+challenge (marker `promo_capi_events`, _id `JoinChallenge:<account>:<id>`,
  written before sending), so replays and restarts never resend. No DB read while CAPI is off;
  otherwise one lookup per join on the partial index `signup_capi_account` (created by
  `ensureSignupIndexes`, only consented campaign claims in it). Retention: a daily api2 job
  (`purgeExpiredCapi`, 03:41 UTC, always on) removes `promo_capi` from claims older than 37 days
  (30-day window + Meta's 7-day event age, `CAPI_RETENTION_DAYS`), and the markers expire after
  the same time (TTL index). Known limit: consent is taken once at signup;
  withdrawing it later on the site does not reach the server, so joins in the remaining window
  may still be reported (the privacy policy says so).
- Inactivity undelegation: campaign accounts created more than N days ago
  (`promo_undelegate_inactive_days`, 30) that have had no rewarded report, arena join or
  check-in in the last N days lose the signup RC delegation
  (`delegateRC` from `pay_account`, max_rc 0), once (`undelegated_at` on the claim). OFF:
  set `promo_undelegate_enabled: true` on **api2** (SECOND_API) and `pm2 restart app`; it only
  logs (dry run, naming the accounts it would undelegate) until `promo_undelegate_live: true`
  too. Cron `promo_undelegate_cron`
  (default `17 3 * * *`).
- Watcher (`promo_watch.js`, api2, every 10 minutes, `promo_watch_cron`): pauses a campaign code
  whose signups of the last 24 h look like one person (same network, numbered names, a burst with
  another sign) and mails `report_emails`; a burst alone or few challenge joins only mail. Limits:
  settings doc field `promo_watch` {net, numbered, burst_min, burst_minutes, join_sample, join_min}.
  It never resumes a code. Resume by hand with `$unset: {paused: ''}`; pause by hand with
  `$set: {paused: true, watch_after: new Date()}`. `promo_watch_enabled: false` in config stops the
  watcher, and with it all campaign signups an hour later.
- `GET /app/signupOffer?page=<series>` or `?code=<code>` -> `{open, reason, code?}`: whether a
  campaign code works now for this visitor (reasons `open`, `paused`, `closed`, `daily_limit`,
  `network_limit`, `unknown`). `page` matches the code's `offer_page`, so the code behind a page can
  be changed in the database alone. Read-only; submit checks everything again.
- Report: `node scripts/promo_report.js [--days N] [--campaign X] [--json]` or
  `GET /admin/promoReport?days=N&campaign=X` (`x-admin-token` header only, no `?token=`): per campaign/code/UTC day
  signups, arena joiners/joins, check-ins, plus clusters (same IP, same /24, numbered names),
  IPs shown only as labels.

## Gadget purchase rules (`gadget_rules.js`)

Gadget buys (`/buyGadget*`, `/buyMultiGadget*`) check on the SERVER, before the signed
transaction is used: `active === true`; the sale window `sale_start` (inclusive) /
`sale_end` (exclusive), and a seasonal product (`specialevent`) with no `sale_end` is not
sold, so a holiday set goes off sale by itself (owned copies keep working); stock (`count`
< quantity in the order = sold out; no numeric count = no limit); `max_per_user` (copies
ever bought, plus this order); `requirements` (User Rank via calcRank, AFIT balance, or N
consumed copies of a named gadget at a level). A failed rank/balance lookup refuses the
buy. Stock is then reserved atomically before the AFIT is taken and given back for
anything not delivered. `GET /productBuyCheck/:user/:product_id` answers with the same
rules (`{ok, reason}`) for the website and apps. Activation runs under a per-user lock
(`gadget-activate`) and refuses more than `gadget_max_active_per_user` (6) active gadgets
per owner. `calcRank` answers a JSON STRING: read it with `gadgetRules.rankFrom`. Counts
stored as numeric strings are enforced (and stored back as numbers on the first buy);
user_gadgets queries match both `user` and legacy `@user`.

Holiday 2026 features (`gadget_extras.js`): `/products` leaves out a product whose
`sale_start` is still ahead (an ended one stays listed: owners activate copies from the
market). A product with `grants_badge` gives that limited badge on delivery, only if
badges.js marks it `granted: 'purchase'` (such a badge is never claimable). A `gift_pair`
product switched on with a friend gives the friend their own ACTIVE copy (`source: 'gift'`,
`gifted_by`, `gift_of` = the buyer's row, one per row) and a `gadget_gift` notice; the
friend name must look like a Hive account (checked before the transaction is used). Gift
copies do not count toward the friend's `max_per_user`. A requirement `{item: 'Arena
Challenge', level: 1, count: 1}` needs a finish of `product.arena_requirement.challenge_id`
(finisher-badge rule, `arena_spotlight.finishersOf`, false until resolved; no id = refused).
Keep `level` on any new requirement item: Android v0.18.0 reads it on items it does not know,
and without it the whole market list fails to load.

Cosmetics (`cosmetics.js`, Snow Globe frame): a product with `cosmetic: {kind: 'frame', id}` and
`cosmetic_until` shows from the moment the user owns a copy (status bought, active or consumed: own
rows only, not `benefic`) until `cosmetic_until`, so a copy the voter used up keeps the frame (owner,
2026-12-23). `GET /activeCosmetics/:user` is public and answers a BARE
array `[{id, kind, until}]` (ISO until), `[]` for an unknown/malformed user or none, never a 404:
Android v0.18.1 reads that shape. Cosmetics never change rewards.

Gadget boost caps (`gadget_boost_caps.js`): the voter caps what stacked gadgets add per report and
boost kind, and stores the caps in force each round in `settings` `{_id: 'gadget_boost_caps', caps,
until, updated_at}`. `GET /gadgetBoostCaps` is public and answers `{caps: {'AFIT:unit': 100, ...}, until}`
for display only; `caps` is `{}` when the doc is missing, older than 3 days, or past its `until`. Never write the doc here.

Reward-only gadgets (`reward_only: true`, e.g. Sleigh Bell, Spotlight Star) are given, never sold:
`saleCheck` refuses them as `no_sale_window` whatever their dates. A granted copy is a normal
user_gadgets row with `source: 'reward'`, `reward`, `reward_ref` and a unique `reward_key` (partial
index `reward_key_unique`), active when the user is under the cap with no active copy (under their
gadget-activate lock; busy = bought). Sleigh Bell (`invite_rewards.js`, resolve tick on api2): an
account created on or after `sleigh_bell_since` (2026-12-23) whose signup row names a `referrer` or
`earned_code_owner` gets one on its FIRST finish of an official, public, individual round with a
verified score (never a check-in round, never a daily round), settled on chain ("first" = first
settled round the sweep sees, which looks back `sleigh_bell_lookback_days` (14): switch it on
within that of `sleigh_bell_since`); the inviter gets one too, at most
`sleigh_bell_max_per_inviter_month` (3) per UTC month of the round's end. Once per invitee ever
(`invite_rewards`, _id = invitee), each round once (`invite_reward_rounds`), slots in
`invite_reward_caps`. A banned, phishing-listed or excluded account on either side means neither
gets one, for good (the claim is marked refused). The sweep waits until the phishing list has
loaded once. The product must be reward_only and never gift_pair. Notice type `gadget_reward`, category `market`. The product record is `active: true`,
`specialevent: true`, NO `sale_end`, `reward_only: true`, a 0 AFIT price entry (older apps read price[0]):
the site then lists it only to owners, who switch their copy on from the market. OFF: `sleigh_bell_enabled: true` and
`sleigh_bell_product_id` (a reward_only product) in **api2**'s config.json, then `pm2 restart app`.
Spotlight Star (`spotlight_star.js`, same tick, after Spotlight): each Spotlight winner (candidate
`status: 'voted'`, `voted_at` on or after max(`spotlight_star_since` 2026-12-24, now - 14 days)) gets one
copy per round won, key `spotlight_star:<round>:<user>`, through `invite_rewards.grantCopy`. Banned,
phishing-listed and excluded accounts are skipped, and so are rounds with a self-reported (check-in) metric.
Same product record shape and notice as Sleigh Bell; its boosts must be `boost_beneficiary: 'self'` only
(a copy can be switched on with a benefic) and its name unique (requirements count consumed rows by name).
OFF: `spotlight_star_enabled: true` and `spotlight_star_product_id` in **api2**'s config.json, then `pm2 restart app`.

Activation (`activationPlan`, before the signed transaction is used) refuses a gadget the user
already has active, or listed twice (`already_active`): the voter consumes ONE active row per
gadget, so a second active copy would boost twice. A copy the user BOUGHT of a gift_pair gadget needs a friend (`friend_required`); only a
received gift copy switches on alone. A gift copy is never given on (no chaining),
the self check ignores case/`@`/spaces, and a gift_pair row never gets `benefic` (the friend is
`gifted_to`). The friend's copy is active only if they are under their cap and have no active
copy of it, else it waits as bought. HIVE-paid buys (`/buyGadgetHive*`, `/buyMultiGadgetHive*`)
follow the same purchase rules; the HIVE is already sent when they are called, so a refused
order whose payment is verified is recorded in `gadget_transactions_hive` with
`status: 'refused', refund_pending: true` (refund by hand) and answers `refund_pending` (left out of `/gadgetPurchaseTrx`). A temporary rank/balance lookup
failure (`requirements_unavailable`) answers before the payment is verified, so the client can retry
(logged with the trx; an Arena requirement with no challenge id is a set-up error, refused as `requirements`).
Stock for a HIVE buy is taken by an atomic decrement AFTER delivery (the HIVE is already paid):
a race past the last copy is logged as OVERSOLD, not undone. Delivery of a HIVE order (`hive_order_delivery.js`) is resumable: the
order row is written first, `_id: 'hive_order:<trx>'` (one per trx), `status: 'pending'`, leased
(`lease_until` + `lease_token`), with the ticket/gadget row _ids and ticket prices picked up front;
each step is marked (`tickets_done`, `stock_idx` before stock is taken, `delivered_idx`) and the row
ends `status: 'delivered'`. A retry of the same trx while it is pending delivers only what is missing
(the row's own user and gadgets); one during another request's lease answers `retryable`. The
Keychain routes let "trx already exists" go on to the buy (a retry, or someone else's call first),
and a trx claimed in `consumed_tx` (same purpose, within 6 h of the claim) with no order row may
continue (`claimWithoutOrder`), only with `hive_order_claim_recovery: true` in config.json. It is
OFF by default: older code does not record one order per trx, so set it on api AND api2 (then
`pm2 restart app`) only once both run 0.3.42 or later, and set it off on both before deploying or
rolling back to anything older. On SECOND_API a sweep every 5 min completes pending orders older than 10 min with a free
lease (`hive_order_sweep_enabled: false` stops it). Rows with no status (older orders) or `refused`
are never resumed; a pending order of an age-flagged account is set `status: 'refused',
refund_pending: true` with what was delivered in `delivered_idx`. `/gadgetPurchaseTrx` hides the
internal fields. Before a rollback below 0.3.42, list `status: 'pending'` orders: older code leaves
them undelivered. Sweep retries of an order that keeps failing back off (`sweep_attempts`,
`sweep_next_at`: 5 min doubling up to 6 h). Activation ids must be 24 lower-case
hex (`isGadgetId`), and the friend's copy is decided under the friend's own `gadget-activate`
lock (busy = it waits as bought).

## Age assurance (18+) (`age_gate.js`)

Actifit is 18+ worldwide (owner, 2026-12-24). The apps read the OS age bracket and send it;
this bot is the single gate (the website relies on it). Published
contract, do not change names, values or status codes:
- Optional body field `age_bracket` on `POST /app/signupQuote`, `/app/signupWithKeys`,
  `/loginChallenge`, `/loginVerify`, `/loginAuth`: `under_13` | `13_15` | `16_17` | `18_plus`.
  The first three are under 18. Missing/null = no signal (as before); any other value = no
  signal too (only a count is logged, never the value).
- `POST /app/ageSignal` (checkHdrs, rate-limited per IP), body `{age_bracket}`: under 18 flags
  the account, ends ALL its sessions (`user_login_token` deleteMany {user}) and answers
  `403 {"error":"age_restricted"}`; 18_plus / no signal answers `200 {"ok": true}`.
- Signup under 18: `403 {"accountCreated": false, "reason": "age_restricted", "retryable": false}`,
  checked FIRST in quote and submit (before settings, slots, claims, broadcast, delegation);
  nothing is stored (except the refusal mark on an already-paid claim, below).
- Login under 18 flags the account only AFTER the key/signature proved control of it (a bracket
  sent with `/loginChallenge` is kept on the nonce as `age_under18: true` until `/loginVerify`),
  then `403 {"error":"age_restricted"}`, no session. `age_bracket` `18_plus` at `/loginVerify`
  or `/loginAuth` clears an app-signal flag after the key is proven; the login then succeeds
  normally (an 18_plus sent with `/loginChallenge` is kept on the nonce as `age_adult: true`).
  Any other flagged account is refused at login, and checkHdrs answers it
  `403 {"error":"age_restricted"}` on every session route. checkHdrs checks this right after the token is verified and before the session
  lookup, so a session that flagging ended still gets this answer (a bad or expired token keeps
  its old answer and the flag is never read for it). Every login reads the flag again (from the
  DB) right after it writes the session; if the account was flagged meanwhile it deletes that
  session and answers `403 {"error":"age_restricted"}`.

Storage: `age_restrictions` `{_id: <account, lowercase>, under18: true, seen_at: <ISO, FIRST
signal>, source: 'app_signal'}`, upserted. The bracket is never stored, logged or forwarded
(analytics, Meta CAPI, notifications). Clearing keeps the row: `under18: false`, `cleared_at`
(ISO), `cleared_by` (`'app_18_plus'` or the support name), `cleared_source` (`'app_signal'` /
`'support'`). Only an `'app_signal'` flag is cleared by an 18_plus login; a `'support'` flag
only by support. A cleared account that signals under 18 again is flagged again (source
`'app_signal'`, new `seen_at`; the earlier `cleared_*`, `flagged_by` and `flagged_at` go). A flag
is one write (`flag()`): a standing flag keeps its `seen_at` and source (a support flag stays
support), and a row never reads as flagged and cleared at once. Only a
"not flagged" answer is cached (60s, in-process); a "flagged" one is always read again, so a clear
is seen everywhere at once. A flag written by another process is seen within 60s by the session
routes; logins and the reward paths (holds, gadget and friend routes, ad rewards, Spotlight,
Sleigh Bell, Spotlight Star) always read the DB. A cached answer never replaces a newer one
written while it was being read.

Support: someone blocked by mistake contacts Actifit through info@actifit.io, Discord or
Telegram (the existing public channels). Support (HiveData) runs the scripts below only after
the owner has approved the case.

Support (scripts, read `config.json` at run time; no HTTP route):
- `node scripts/age_flag.js <account> --by <name>`: sets a support flag (source `'support'`,
  `flagged_by`, `flagged_at`) and ends the account's sessions.
- `node scripts/age_clear.js <account> --by <name> [--dry-run]`: clears a flag of any source
  (`cleared_source: 'support'`) and prints the account's held rewards. After clearing, support
  tells the user to clear the Actifit app's storage (or reinstall the app), so the phone's own
  flag goes too.
- `node scripts/age_held_rewards.js <account> [--mark-paid <id> --by <name>]`: lists the held
  rewards (a held item its payout's own records show paid is marked `ALREADY PAID - do not pay`;
  an item's `note` is printed); `--mark-paid` marks one paid by hand (refused while the account
  is flagged, and when the payout's own records show it was paid automatically). Nothing is paid
  automatically. Held ids can contain spaces (`web_reward:Web Edit:...`): quote them on the
  command line.
- Each script takes only its own options (another script's `--dry-run` or `--mark-paid` is refused). The three scripts refuse to act on an unknown option, an option where a value belongs, a
  `--by` that is not a simple name (letters, digits, `.`, `_`, `-`, up to 32) or anything but
  exactly one valid account. `age_flag.js` warns (and still flags) an account with no balance,
  session or age record. A flag set again (app or support) drops the previous `cleared_*` fields.
  `scripts/backfill_delegation_rewards.js --apply` records the held items first, as the daily job.

Also refused / skipped for a flagged account. Public routes answer the same for every account
until the signed transaction or payment is verified; a refusal is answered only after that
proof, with an answer the route already gives.
- gadget buys (AFIT and HIVE; a refused HIVE payment is recorded for a refund, with an internal
  reason for support). `/productBuyCheck` has no age rule.
- gadget activation by a flagged owner. The friend (benefic) is not checked: a flagged account
  has no session and its payouts are skipped.
- friend requests and acceptances signed by a flagged account (`/addFriend*`, `/acceptFriend*`;
  cancel and drop stay allowed), and a failed lookup: answered exactly as the route answers a
  transaction that does not verify (`/addFriend*` `200 {status: 'error'}`, `/acceptFriend*`
  `200 {status: 'error', message: 'Transaction verification failed'}`; no session is involved, so
  no `age_restricted`). The other side is not checked, for the same reason.
- web vote/edit/comment AFIT rewards, ad rewards (`/ssv-verify`; a failed lookup puts the
  intent back for a retry), earned-code redemption of a flagged owner.
- the Arena tailer: `join`, `checkin`, `challenge_create` (`arena.NOT_ELIGIBLE`, after the
  idempotency checks), logged without the trx id, as is the held-ops replay output.
- settlement: flagged users left out of the settle (no place, prize or badge), matched by
  `accountKey`; only `participants_kind: 'user'` challenges are filtered. Owner decision
  (2026-12-26): a flagged player is set aside: everyone else moves up and the prizes go to the
  other participants, exactly as the settlement always worked. No Arena prize is held, and
  clearing a flag later gives back no place or prize for a round already settled.
- Spotlight, Sleigh Bell and Spotlight Star (like a banned account).
- paid signup: a refused submit for an existing PAID claim that is still open (pending or
  processing, also while it is being finalized; paid or not yet) sets `age_refused_at` on it
  (first time kept; read-only lookup, no claim is ever created; never on a created or failed
  claim) and removes its expiry, so it stays on record. If that claim's account was already
  created (a finalize stopped part-way), the mark flags the account at once. Such a claim is
  never created: every later submit is refused, checked before the lease and again right
  before the broadcast. If the mark lands while a broadcast is in flight or the signup is
  being finalized, the new account is flagged; finalize checks again before the delegation and
  its last write only lands on an unmarked claim, so whatever has not run yet is skipped. A
  signup reward (and referral) the signup record already credited is never reversed
  automatically: the claim keeps its real `reward_amount` with `reward_recorded_before_refusal`
  and `referral_credited_to`, for support to decide. Support decides: signup_watch.js lists
  each marked claim that received something under "Age refusals: review by hand" (status,
  broadcast attempted, account flagged as read from `age_restrictions`, or unknown when that
  read fails, listed again once it works or after an hour; every transfer seen on its memo,
  naming those already in "Refunds owed"; a reward already credited), again whenever that
  changes, with fixed instructions to check the chain first. The recorded payment is listed
  even when the transfer index can't be read (a claim already listed waits for the index). An
  open marked claim's transfers never appear under "Unmatched payments", and one digest never
  names a transfer in both sections. The scan uses the partial index `signup_age_refused`.
- delegations.js reward runs: the daily delegator AFIT, the weekly HIVE/HBD file, the AFIT ->
  H-E move, the gadget buy prize draw and the BSC bridge queue (a flagged account's entries are
  held: they stay pending). The AFITX airdrop is commented-out code.

Held rewards: a payout skipped for a flagged account is never forfeited (the Arena excepted,
above). What it would have been paid is recorded in `age_held_rewards` `{_id: <key per payout>,
user, kind, amount, currency, ref, held_at, status: 'held'}` (upsert on the key, so a rerun never
records it twice), then the payment is skipped as before. Each run holds only after its own ban,
phishing and cap checks (ad ban list and once per tier and day; Sleigh Bell refusals and the
inviter's monthly cap; Spotlight Star exclusions, bans and phishing list), so an item is only
held if it would really have been paid.
A reward is never both paid and held (`age_gate.paidInLedger` reads each payout's own record):
- nothing is held that its payout record shows paid already (`user_gadgets.reward_key`, the
  day's `Delegation` / `Delegation On Behalf` row of that delegator, the day's ad reward row, the
  day's web reward row). api2 and a local checkout can both write `HIVErewards<day>.json`, with
  different contents, and only api2's file is paid (by hand; the owner no longer runs the weekly
  job locally, 2026-12-28), so being listed in a file an earlier run wrote is not a payment: such
  an item is still held, with `note: 'listed by an earlier run in <file> on <day> (host <host>);
  pay unless the file that was actually PAID (api2's) contains them'`;
- a held item owns its payout: while it exists (any status) the automatic run never pays that
  reward (the Sleigh Bell / Spotlight Star copy is not granted, the daily row and the weekly
  file line are left out, the ad reward answers "already rewarded", the web reward is not
  written). Support pays it by hand, under a record of its own (not the automatic run's key or
  row), then marks it paid;
- `--mark-paid` (`markHeldPaid`) is refused when the payout record shows it paid automatically.
The weekly HIVE/HBD file's record is `weekly_reward_payees` `{_id: '<chain>:<week Monday>:<delegator>',
chain, week, user, orig_account, steem, sbd, file, host, listed_at}` (`host`: `os.hostname()` of the
machine that ran it), written just before the file (first listing kept); it only feeds that note. A held write in the daily delegation run and the weekly
file, and the `weekly_reward_payees` write, are tried 3 times before the run stops (nothing paid,
no file; the rerun does both). The weekly run refuses a start that is not a Monday (UTC), saying
to run again on Monday after 00:00 UTC. Each run writes a new file: an earlier file of the same
day is never replaced (`HIVErewards<day>.json`, then `HIVErewards<day>-2.json`, ...; a warning
names the earlier file, and a name taken between the check and the write moves to the next free
one, up to 50, the run's records following it), and a failed write fails the run. Pay only the
file named in the run's last `fileName:` line. A failed daily AFIT run is logged at once and does
not stop the Monday file; when both fail, the run's error names both.
The HIVE and HBD items of one delegator are written together; a delegator left out with only one
of them held gets the other held too.
- `delegation_reward:<chain>:<day>:<delegator>` (daily AFIT, written with the run's rows, not in
  a test run), `weekly_reward:<chain>:<week Monday>:<delegator>:<HIVE|HBD>` (the weekly file's sums);
  `user` is the payee (an alt account when the rewards go there), `ref.orig_account` the
  delegator;
- `sleigh_bell:self:<invitee>` / `sleigh_bell:inviter:<invitee>` and
  `spotlight_star:<challenge>:<account>`: the gadget copy (`amount: 1`, currency
  `gadget:<product id>`) for each flagged side (Sleigh Bell then refuses the claim as before);
- `ad_reward:<reward row id>` (`ad_reward:adreward:<user>:<tier>:<UTC day>`; v1 intents only:
  the legacy format names the user without proof, so it is refused for a flagged account)
  and `web_reward:<activity>:<day>:<account>`.
Not held: the AFIT -> H-E move and the BSC bridge (the account's own funds; the order or entry
stays as it is), and the random draws (the gadget buy prize draw, Spotlight): a flagged account
is not in the draw, so there is no amount it would have been paid. AFIT for reports is paid by
the actifit-voter repo, not here: it needs its own change.
Rollback note: code from before the held rewards (master before #306) does not know them or the
flag. It pays and grants to accounts that are still flagged, and pays the rewards held here
(daily AFIT, the weekly file, ad and web rewards, and within its lookback the gadget copies,
Spotlight Star 14 days), leaving the held items marked held. After such a rollback, check
`age_held_rewards` against each payout's records (`user_gadgets.reward_key`, `token_transactions`,
the weekly files) by hand before marking anything paid. On Mondays, do not deploy (or roll back,
or restart api2) from shortly before 08:00 UTC, when api2 writes the weekly file that is paid,
until that file has been checked and the owner has taken it: a restart around 08:00 can skip the
job. Every push to master deploys, so this also means: do not merge to master in that window.

Lookups: checkHdrs and the routes above use that cache; login always reads the DB fresh. A
failed lookup refuses (retryable where the route has a retry path).

`age_gate_enabled` (default true): only `false` / `"false"` turn every check off;
`/app/ageSignal` then still answers 200 ok and stores nothing.

## New-account delay (`new_account_delay.js`)

Owner, 2026-12-28. A Hive account younger than `new_account_delay_days` (default 7, from its
on-chain `created` time, read as UTC) gets no web vote/edit/comment AFIT rewards
(`rewardActifitTokenWeb`, after the session and ban checks, nothing held), cannot place an AFIT
move order (`/initiateAFITMoveSE` answers "New accounts can move AFIT to Hive-Engine from
<date> UTC.", the time rounded up to the minute), and the daily AFIT move job skips its order
(left as it is, like a flagged account's; the order's `afit_powerdown_days` life still runs).
A creation time that cannot be read refuses (retryable) and is read again next time; a read
one is cached in-process (it never changes). Chain reads give up after 15 s; the daily job
reads through the multi-node client and, after 3 unreadable ages in a row, skips the rest of
that day's orders without asking (logged `error - AFIT move for ...`). An account the node answers
does not exist (an empty `get_accounts` list) is refused and skipped too, but leaves the count of
unreadable ages as it is; when that is the answer for every account asked, the run logs one
`error - AFIT move: the Hive node found none ...` line. `new_account_delay_days`
takes a number from 0 to 365 (0 turns it off; anything else means 7). The test config sets 0,
so route tests never reach the chain.
While an account is that young and reaches one of those paths, its creator is read from its
first history entry (once, when the answer has the creation op) and the creator's ban status
(the cached list) on each such check until the row is written: if the creator has an active ban
(security holds included), the account is listed in `new_account_reviews` `{_id: <account>,
user, creator, created_at, listed_at, reason: 'created_by_banned', status: 'open'}` (first
listing kept). An account first seen after its delay is not looked at. It is only listed:
nothing is held or refused because of it. Nothing reads the list automatically: support looks
at `db.new_account_reviews.find({status: 'open'}).sort({listed_at: -1})` with the owner.
Tips, the AFIT-for-upvote exchange and the BSC bridge are not delayed (owner's scope).

## Gemini (AI) — the key lives only here

`ai_proxy.js` serves the apps' AI features (`/ai/chat`, `/ai/workoutPlan`,
`/ai/translate`) with `config.gemini_api_key`. Google suspended the Gemini project
twice after keys built into the Android app were harvested from the APK, so:
**never ship a Gemini (or any billable) key in an app or client bundle.** Routes
build their own prompts (no generic relay), need a session, and count against
`ai_limits` (per account per UTC day, plus a global cap). `ai_enabled: false`
switches them off. Never log prompts or answers (health data).
`gemini_model` must be one the key's project may use: Google limits retired models (2.5)
to projects that used them before, and a new key gets `404 NOT_FOUND` (logged as
`ai chat: Gemini HTTP 404 NOT_FOUND`). The thinking setting differs by model family
(`thinkingFor`: 2.0 none, 2.5 a budget, Gemini 3 a level). Errors use 500, never 502/504: Cloudflare swaps those for its own page.

## Push registration (`notif_tokens.js`)

`POST /registerUserNotification` takes an optional session (`x-acti-token` or `authorization`). With a valid one, the
token replaces the earlier token of that user and app (and `webid`), and the row is marked
`proven: true`. Without one (the apps released up to 2026-12) the token is only added: rows marked
`proven` are never changed, and at most `MAX_UNPROVEN` other rows are kept per user. An expired or
replaced session counts as none, so the token is still added; a live session of another account is refused.
An account on hold or restricted for age is answered 403 before that, also with a replaced session.
`pushTokens` picks what a push goes to: each token once, `proven` rows first, 500 at most.
An app that starts sending its session needs no server change.

## Failing routes (`async_routes.js`)

Every route registered on `app` answers 500 (never cached) when its async handler rejects, unless it
already answered. A callback given to a library is not covered: catch its errors there. Still `return` after an early answer: the wrapper does not stop the code that follows.

## Security holds outside the HTTP routes

`banCheck.status(user)` returns `{banned, hold}`, or null when the ban list cannot be read. The Arena
tailer and `scripts/replay_arena_held_ops.js` refuse ops of a held signer, and `/ssv-verify` refuses
every active ban. All three treat null as an error to retry, never as "not held".

## Conventions

- Use `git -C <path>` (not `cd && git`).
- Every substantive PR gets an independent multi-agent review round before merge.
- Document analysis/review findings on the PR/issue, not just in chat.

# CLAUDE.md

Guidance for Claude (and humans) working in this repo. This repo is public: never add personal data, real account values or secrets.

## What this is

Mock Interview: users practise job interviews out loud with an AI interviewer, then get a scored report with quotes from their own answers. Users sign in with Google and bring their own AI key (Gemini, OpenAI or Claude).

## Architecture

One Cloudflare Worker serves everything (free plan is enough).

| Path | Role |
|---|---|
| `public/` | Static app: plain HTML, CSS, JS modules. No build step, no third-party scripts. |
| `public/_headers` | Strict CSP and security headers. No inline scripts or styles. |
| `public/og.png`, icons, `site.webmanifest` | Link preview and favicons. The og/twitter tags in the HTML pages use the absolute live URL; change it if the domain changes. |
| `public/js/app.js` | Screens: onboarding, home, setup, settings, report. |
| `public/js/call.js` | Live call: Gemini Live / OpenAI Realtime engines, backup voice mode. |
| `public/js/scoring.js` | Combines scoring runs, verifies quotes against the transcript. |
| `public/js/pdf.js`, `public/vendor/pdfjs/` | Resume PDF text extraction in the browser (pdf.js, copied by `npm run vendor`). |
| `src/worker.js` | API routes, auth, CSRF checks, rate limits, daily retention cron (`scheduled`). |
| `src/providers.js` | Calls to Gemini, OpenAI, Anthropic with the user's key; model discovery; live tokens. |
| `src/prompts.js` | Brief, interviewer and scoring prompts. |
| `src/config.js` | Models, role families, levels, rounds, scoring, limits. Any top-level key can be overridden at runtime with a row in the D1 `config` table. |
| `src/dev-entry.js` | Local dev only: wraps the worker and adds `/api/auth/dev`. Never imported by `worker.js`. |
| `src/security.js` | AES-GCM key encryption, session cookie signing, ids. |
| `public/admin.html`, `public/js/admin.js` | Owner-only stats page (30-day visitors, sign-ups, interviews). Data from `GET /api/admin/stats`, which answers 404 unless the signed-in email equals the `ADMIN_EMAIL` secret (`npx wrangler secret put ADMIN_EMAIL`). Visits are counted in `countVisit` (worker.js) into the `visits` table: cookieless, daily salted hash, no IP stored. Page loads of `/` and `/index.html` are routed to the Worker first (`run_worker_first` in wrangler.jsonc); before 19 Dec they were served straight from static assets, so the counter stayed at zero. Page also shows a 30-day funnel (`public/js/funnel.js`: Visitors, Clicked sign-in (event `signin_click`, logged in the `/api/auth/google/start` route, skipped when the Referer is /admin), Sign-ups, Started, Done, Scored, with % lost from the step before) and New vs Returning columns (`NEW_RETURNING_SQL`: a user's first ever `call_started` event is New). Tests: `test/stats-funnel.test.mjs`. |
| `migrations/` | D1 schema. |
| `test/` | `node --test` unit tests. |

## Run locally

```bash
npm install
npm run vendor
cp .dev.vars.example .dev.vars   # fill in random secrets
npm run db:init:local
npm run dev                      # http://localhost:8787
```

For local testing without Google, add `DEV_LOGIN=1` to `.dev.vars` and open `/api/auth/dev`. The route lives only in `src/dev-entry.js`, which `npm run dev` runs (`wrangler dev src/dev-entry.js`). `wrangler deploy` bundles `src/worker.js`, so production has no dev login at all. It also only answers on localhost.

## Deploy

```bash
npm test
npx wrangler deploy
npx wrangler secret list            # expect ADMIN_EMAIL, GOOGLE_CLIENT_SECRET, KEY_ENCRYPTION_SECRET, SESSION_SECRET
npx wrangler d1 migrations apply mock-interview --remote   # after adding a migration
```

`wrangler.jsonc` in the repo holds placeholders (`REPLACE_ME`, zero `database_id`). Real values are filled in locally before deploying and must never be committed.

## Key decisions

- Scoring runs in the browser but is held in a module-level map in report.js, so it survives in-app navigation; a notifier shows a toast when it ends. Closing the tab still stops it (Home then offers Score again).
- Scoring (`/score-run`) uses the provider's streaming mode: idle timeout 60 s between chunks (120 s before the first), 240 s total cap shared with one automatic retry on timeout. The browser waits 270 s. Each run logs `score_run` / `score_run_fail` (provider, model, turns, prompt size, ms, retry) to the events table and the Worker log.
- Bring your own key. Gemini and OpenAI give live voice; Claude has no realtime voice API, so Claude-only users run calls in backup voice mode (browser speech + text model).
- Users' API keys are encrypted with AES-GCM in D1 and never sent to the browser. The browser only gets short-lived live tokens (Gemini ephemeral token, OpenAI client secret).
- Google sign-in uses the OAuth code flow with PKCE and a signed HttpOnly cookie. State-changing requests need a same-origin `Origin` and `X-Requested-With: mi`.
- Strict CSP, no inline scripts.
- Quick drill: home card opens setup with 5 minutes and a topic picker (`drills` in config.js: intro, hr, tech, why) instead of round and length. Same company/JD/brief steps. The topic maps to a round, is saved in `sessions.drill` (migration 0005, apply remotely before deploy), steers the interviewer prompt (`quickDrill` in prompts.js), and the scoring prompt only counts skills actually asked. History and report show "Quick drill: <topic>". Normal interviews stay 10 minutes or more.
- Prompts and model lists live in `src/config.js` so they can be changed without code edits.
- No personal data of the owner anywhere in the repo (a test checks the config). One exception, chosen by the owner: `public/about.html` shows their name, photo (`public/creator.jpg`) and LinkedIn link.

## Gotchas learned

- Gemini ephemeral tokens: `POST v1alpha/auth_tokens`. The REST body uses `bidiGenerateContentSetup` (plus `fieldMask`), not the SDK's `liveConnectConstraints`, which Google rejects with "Unknown name". With an empty `fieldMask` the token's setup replaces the browser's setup entirely, so keep `fieldMask` listing only the locked fields.
- Live voice failures must show the reason on the call screen. Never fall back to backup voice mode silently. Google's error detail is logged to the D1 `errors` table (`kind = 'live_token'`).
- `HEAD` requests to API routes return 403 (CSRF check). Test routes with `GET`.
- Gemini model lists rot. Google shuts models down (2.5 Flash went in Oct 2026); when `models.gemini.search` held only 2.5 models, every brief silently lost web search. Keep `search`, `fast` and `thinking` in `src/config.js` in step with Google's grounding and thinking docs. `searched` comes from the response's `groundingMetadata`, not from attaching the tool.
- Speed: Gemini 3+ thinks at medium/high by default, which made briefs ~1 min. `thinking` sets low/minimal per model. Scoring passes and camera notes run in parallel in the browser. `brief_ok` and `score_run` events log model and ms (no content) for measuring.
- The brief is streamed (`streamBrief`, NDJSON to the browser) because free-tier Gemini calls can take 50 s or more. Two Gemini models race and the first to write wins; a silent or failing one is replaced. OpenAI and Claude are not raced (paid per request). Failed or slow briefs leave a `brief_trace` row in `errors`.
- Workers static assets ignore `Range` requests (always 200), and Safari needs ranges to play video. The landing card video (`public/media/`) is therefore fetched and played from a blob URL (`playSample` in `app.js`).
- Brave blocks the browser speech APIs that backup voice mode needs. Test in Chrome or Edge.

## Conventions

- Run `npm test` before every deploy.
- House rule (Afsal, 20 Dec 2026): when a change to this project is finished and checked (tests pass), commit, push to `main` and deploy without asking again. This overrides the global "ask before push or deploy" rule for this project only. Real IDs in `wrangler.jsonc` still never get committed. Remote D1 migrations and secret changes still need his OK.
- `/admin` is for Afsal only. Anyone else must see no stats, headings or notes, only the sign-in link or "Not available".
- Never commit real values in `wrangler.jsonc` vars or `database_id`, and never commit `.dev.vars` or `.env`.
- Keep changes small and in the existing plain-JS style; no frameworks or bundlers.
- Work only inside this repo. Don't read or modify files outside it.

## Security notes (15 Dec audit)
- A garbled session cookie must read as signed out (401), never a 500: a 500 writes to the `errors` table, so it would let anyone burn the free D1 write quota. Covered by `test/security.test.mjs`.
- Counted page visits are capped per IP by the `VISIT_LIMITER` rate-limit binding (wrangler.jsonc `ratelimits`). The code skips the cap if the binding is missing.
- Per-user write budget is 1000 per hour (normal use is a few hundred).
- Known, accepted: an old cookie from before an account deletion works again if the same Google account signs up again (same user id, epoch 0). Free-tier D1 can still be exhausted by many real Google accounts; watch the D1 dashboard.

## Hardening (17 Dec)
- Config: `loadConfig` caches the merged D1 overrides for 60 s per isolate. `mergeOverrides` drops rows that are broken JSON, not a known section, or the wrong type, and merges objects section by section. Changing a `config` row takes up to a minute to show. Nothing may mutate the config object (it shares parts with `DEFAULT_CONFIG`).
- Errors table: kind `friendly` rows are provider-side failures (`quota_*`, `timeout`, `provider_down`, `provider_error`, `network`, `empty`, `key_invalid`, `model_missing`, `no_model`, `token_failed`) as `code path provider model Nms`. Failure rate = these rows against `score_run` events. Kind `oauth` = failed sign-in, `cron` = cleanup failure.
- Daily cleanup removes at most 20 inactive accounts per run (`PURGE_BATCH`), one try/catch each; a backlog clears over several days.
- Sign-in callback never 500s: Google unreachable, bad code or bad token all redirect with `signin_error=failed`.
- Call audio (iPhone Safari): `primeAudio()` runs first in the Start click handler so the AudioContexts are created inside the tap; the call takes them with `takeCtx()`. On `visibilitychange` the call saves, re-requests a screen wake lock, resumes audio and reconnects a dead Gemini socket (`onVisible`). `pagehide` saves too. Not testable in Node: check on a real iPhone (start a call, lock the phone for 20 s, unlock).

## Batch 2 (17 Dec)
- Autosave is append-only. The browser (`CallSession.save`) sends only turns from `txSent` on plus `transcriptFrom`; the server (PATCH `/api/sessions/:id`) keeps `stored.slice(0, from)` and replaces the rest. `txSent` moves only after the server confirms, to `count - 1` because the newest turn can still grow. Beacon saves (tab hide/close) never move it. A `from` beyond what is stored answers 409 `transcript_gap` and the browser resets `txSent` to 0 and resends all. The final save on call end always sends the whole transcript. Body without `transcriptFrom` still replaces everything (old behaviour). D1 still rewrites the row, so this saves upload size and CPU, not row writes.
- Gemini live token: if Google rejects the locked config (400), `geminiLiveToken` falls back to a model-only lock and returns `locked: false`. The worker then logs `gemini_token_unlocked` and writes an `errors` row of kind `live_token_unlocked` (check it after Google changes the API). Calls still work.
- Privacy page states that backup voice mode uses the browser's speech recognition and the audio goes to the browser maker. The consent version was not bumped (text clarification only); bump `legal.consentVersion` in config.js if you want everyone to re-accept.
- Tests added: `crypto-cookie.test.mjs` (AES-GCM, cookies), `api-session-patch.test.mjs` (ownership, validation, scoring claim, append autosave, write budget 429), `gemini-token.test.mjs`. The fake D1 in `api-session-patch.test.mjs` mimics only the statements those routes use; it checks logic, not real SQL.

## Scoring after reload (18 Dec)
- Scoring results are saved by the browser tab that ran them, so a reload or closed tab orphans the server claim (status `scoring`, 270 s lock). The scoring tab writes a heartbeat to `localStorage` (`scoring-hb:<id>`, every 3 s). A tab that hits `already_scoring` waits ~10 s; if there is no fresh heartbeat it releases the claim (`scoring_failed`) and scores again at once, showing the normal progress animation. Another device scoring the same interview has no heartbeat here, so it could be taken over (costs a second scoring, no data loss). Not yet deployed.
- Home page (signed out) has no "By continuing you agree..." line under the sign-in button (removed 20 Dec). Consent is recorded only at onboarding: the checkbox "I am 18 or older and agree to Privacy and Terms" posts to /api/me/consent (stores consent_version). Footer links to Privacy and Terms.

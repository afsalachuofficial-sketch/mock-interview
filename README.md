# Mock Interview

Practise job interviews out loud with a realistic AI interviewer, then get a detailed report with scores, quotes from your own answers and what to fix.

- For job seekers from fresher to senior, across tech, data, product, design, sales, marketing, operations, finance, HR and support.
- Sign in with Google. Upload your resume (PDF), paste a job description, pick a round and length.
- Bring your own API key: **Google Gemini** (free tier, live voice), **OpenAI** (live voice), or **Anthropic Claude** (briefs and scoring; calls run in backup voice mode because Claude has no realtime voice API).
- Practice tool only. Not a hiring assessment. Not affiliated with any company you practise for.

## How it works

| Part | Where | Notes |
|---|---|---|
| Web app | `public/` | Plain HTML, CSS and JS modules. No third-party scripts. Strict CSP in `public/_headers`. |
| API | `src/worker.js` | One Cloudflare Worker. |
| Database | Cloudflare D1, `migrations/` | Users, encrypted keys, resume text, interviews, snapshots, events. |
| Prompts, models, rounds, scoring | `src/config.js` | Override any top-level key at runtime via the D1 `config` table, no redeploy. |

Security model:
- API keys are encrypted with AES-GCM (secret `KEY_ENCRYPTION_SECRET`) and never sent back to the browser.
- Live calls use **short-lived tokens**: Gemini Live ephemeral tokens (1 use, must start within 2 minutes) and OpenAI Realtime client secrets (2 minutes to connect).
- Text calls (brief, backup voice turns, scoring, camera tips) are made by the Worker.
- Login is Google OAuth (code flow + PKCE) with an HttpOnly, SameSite=Lax, signed session cookie. State-changing requests require same-origin `Origin` and an `X-Requested-With` header.
- Per-user rate limits on AI calls, tokens and sessions.
- Camera is opt-in. Snapshots auto-delete after 30 days, interviews after 1 year, inactive accounts after 2 years (daily cron).
- Users can download all their data and delete their account from Settings.

## Run locally

Needs Node 20+.

```bash
npm install
npm run vendor                     # copies pdf.js into public/vendor
cp .dev.vars.example .dev.vars     # then fill in real random secrets
npm run db:init:local
npm run dev                        # http://localhost:8787
```

For local testing without Google sign-in, add `DEV_LOGIN=1` to `.dev.vars` and open `http://localhost:8787/api/auth/dev`. The route exists only when you start with `npm run dev` (it is not in the deployed worker) and only works on localhost.

Unit tests: `npm test`.

## Deploy to Cloudflare (free plan)

1. **Google sign-in.** In Google Cloud Console, create an OAuth client (type "Web application"). Add the authorised redirect URI `https://YOUR-DOMAIN/api/auth/google/callback` (and `http://localhost:8787/api/auth/google/callback` for local use). Put the client ID in `wrangler.jsonc` (`GOOGLE_CLIENT_ID`).
2. **Database.** `npx wrangler d1 create mock-interview`, copy the `database_id` into `wrangler.jsonc`, then `npm run db:init:remote`.
3. **Secrets.**
   ```bash
   npx wrangler secret put KEY_ENCRYPTION_SECRET   # 32+ random characters. Changing it makes saved keys unreadable.
   npx wrangler secret put SESSION_SECRET          # 32+ random characters. Changing it signs everyone out.
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler secret put ADMIN_EMAIL             # optional: the Google email allowed to open /admin.html (stats)
   ```
   Generate random values with `openssl rand -hex 32`.
4. **Your details.** Set `APP_NAME`, `SUPPORT_EMAIL` and `GRIEVANCE_OFFICER` in `wrangler.jsonc`. Read and adapt `public/privacy.html` and `public/terms.html`, and have a lawyer review them.
5. `npm run deploy`.

## Changing models or prompts without a redeploy

Each top-level key in `src/config.js` (for example `models`, `interviewerRules`, `scoring`, `limits`) can be replaced at runtime:

```bash
npx wrangler d1 execute mock-interview --remote --command \
  "INSERT OR REPLACE INTO config (key, value_json, updated_at) VALUES ('limits', '{\"aiCallsPerHour\":60,\"tokensPerHour\":20,\"sessionsPerDay\":10}', strftime('%s','now')*1000)"
```

The value replaces the whole key, so copy the full object from `src/config.js` and edit it.

## Analytics

First-party only, no trackers: the `events` table records funnel steps (signup, key added, key OK, call started, call completed, scored, backup mode, errors) with no content. The `errors` table records error types. Workers Observability is on in `wrangler.jsonc`.

Example:
```sql
SELECT name, COUNT(*) FROM events WHERE created_at > strftime('%s','now','-7 days')*1000 GROUP BY name;
```

## Free tier and abuse

The app is pure bring-your-own-key, so AI costs sit with each user. If you ever offer free minutes on your own key, add Cloudflare Turnstile on sign-up, per-user minute caps and a hard monthly spend cap first.

## Licence

pdf.js is included under the Apache 2.0 licence (`public/vendor/pdfjs/LICENSE`).

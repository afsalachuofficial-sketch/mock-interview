/* Local development entry only. `npm run dev` runs this file; `wrangler deploy` uses src/worker.js, so this route is never in the production bundle.
   Adds a test sign-in without Google. Needs DEV_LOGIN=1 in .dev.vars and a localhost address. */
import worker, { route, getUser, fail, now } from "./worker.js";
import { makeSessionCookie } from "./security.js";

route("GET", "/api/auth/dev", async ({ env, url, secure }) => {
  if (env.DEV_LOGIN !== "1" || !["localhost", "127.0.0.1"].includes(url.hostname)) return fail("not_found", "Not found.", 404);
  const id = "dev-user";
  if (!(await getUser(env, id))) await env.DB.prepare("INSERT INTO users (id, email, name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").bind(id, "test@example.com", "Test User", now(), now()).run();
  const ep = await env.DB.prepare("SELECT session_epoch FROM users WHERE id = ?").bind(id).first();
  return new Response(null, { status: 302, headers: { Location: "/", "Set-Cookie": await makeSessionCookie(env, id, ep.session_epoch, secure) } });
}, { auth: false });

export default worker;

/**
 * The Worker routes: a visitor's session to their sandbox, the browser API
 * (owner only: the session cookie carries the owner secret), and each
 * agent's MCP URL (the secret in the URL is the grant). The page itself is
 * served as static assets.
 */
import { dockConnectPage } from "./dock-connect-page.ts";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { ApcProfile } from "@tineira/apc-protocol";
import { apcJsonResponse, apcManifest, handleDockGiveBack, profilesRefusal } from "@tineira/apc-server";
import { REGIONS, type Region } from "../model/seed.ts";
import { givenBack, isOwnerStateRequest, ownerRequestRefusal, publicOrigin } from "./dock-app.ts";
import { applyFramingHeaders, EMBED_HERO_PATH, embedAncestors, embedHeroCsp, embedMessageOrigin, embedParentOrigin, heroDocument, type EmbedEnv } from "./embed.ts";
import { SANDBOX_TTL_MS, servedProfiles, type Env } from "./sandbox.ts";

export { Sandbox } from "./sandbox.ts";
export { WakeBudget } from "./wake-budget.ts";

const COOKIE = "apc_session";
type Stub = DurableObjectStub<import("./sandbox.ts").Sandbox>;
/** `heroCsp`: set only by the /embed/hero route, once the document it serves proved it is the hero (TIN-1070). */
type Vars = { sid: string; owner: string; heroCsp?: string };

const app = new Hono<{ Bindings: Env & EmbedEnv; Variables: Vars }>();

// Framing (TIN-1070): no Pulse answer may be framed by any site (frame-ancestors 'none', X-Frame-Options: DENY), with
// nosniff and no-referrer, except the hero view's own 200, which only EMBED_PARENT_ORIGIN may frame. That exception is
// never read from the URL or the status alone: the /embed/hero route sets it only after the document it serves proved it
// is the hero (heroDocument: its marker and entry, not the full app's). Registered first, so the early answers of the
// middleware below (profilesRefusal, the M6 refusals, a 404) carry the headers too. What the assets answer before the
// Worker runs gets the same headers from public/_headers. A WebSocket upgrade (101) is left as it is.
app.use("*", async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  const heroCsp = c.req.method === "GET" && new URL(c.req.url).pathname === EMBED_HERO_PATH && c.res.status === 200 ? c.get("heroCsp") : undefined;
  c.res = new Response(c.res.body, c.res);
  applyFramingHeaders(c.res.headers, heroCsp ? { csp: heroCsp } : null);
});

// A typo in APC_PROFILES serves no agent path at all, with the reason in the log and in the answer
// (never both profiles by default). Registered first: Hono runs middleware in registration order.
app.use("/mcp/*", async (c, next) => profilesRefusal(c.env.APC_PROFILES, "Pulse") ?? next());
app.use("/apc/*", async (c, next) => profilesRefusal(c.env.APC_PROFILES, "Pulse") ?? next());
app.use("/.well-known/apc.json", async (c, next) => profilesRefusal(c.env.APC_PROFILES, "Pulse") ?? next());

// Every POST the page sends has a body, and many routes (Connect an agent, Revoke, a refusal) never read it. The local
// runtime then answers the next request on that connection with "fetch failed", which the page saw as a /state 500
// (TIN-995). So an unread body is drained after the route, whatever it answered: the page's few bytes are read to the
// end; past DRAIN_MAX_BYTES or DRAIN_MAX_MS the rest is cancelled, never buffered or waited for. Registered before the
// other /api middleware, so their early answers are covered too.
const DRAIN_MAX_BYTES = 64 * 1024;
const DRAIN_MAX_MS = 500;
app.use("/api/*", async (c, next) => {
  await next();
  const body = c.req.raw.bodyUsed ? null : c.req.raw.body;
  if (body) await drain(body);
});

/** Read a body to its end if it is small and quick, else cancel the rest. Never throws, never holds more than one chunk. */
async function drain(body: ReadableStream<Uint8Array>): Promise<void> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), DRAIN_MAX_MS)));
  try {
    for (let read = 0; read <= DRAIN_MAX_BYTES; ) {
      const chunk = await Promise.race([reader.read(), late]);
      if (chunk === "late") break;
      if (chunk.done) return;
      read += chunk.value.byteLength;
    }
    // Too big or too slow: cancelled, not awaited (a stuck source must not hold the answer).
    reader.cancel().catch(() => undefined);
  } catch {
    // a broken stream needs no draining
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const stubFor = (env: Env, sid: string): Stub => env.SANDBOX.get(env.SANDBOX.idFromName(sid));
/** The profiles Pulse serves (servedProfiles: APC_PROFILES, with Dock only on the standard's deploy), the same the sandbox and the page use. */
const offers = (env: Env, profile: ApcProfile): boolean => servedProfiles(env).includes(profile);

/**
 * Call a sandbox, retrying a retryable failure with a fresh stub (a stub is
 * broken after one). Every RPC method of the sandbox is idempotent: init
 * returns the existing owner, reads only read, a pin replaces the pin.
 */
async function rpc<T>(env: Env, sid: string, call: (stub: Stub) => Promise<T>, tries = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call(stubFor(env, sid));
    } catch (error) {
      const retryable = (error as { retryable?: boolean }).retryable === true || /Network connection lost/i.test(String(error));
      if (!retryable || attempt >= tries) throw error;
    }
  }
}

function session(cookie: string | undefined): { sid: string; owner: string } | null {
  const m = cookie?.match(/^([0-9a-f]{32})\.([0-9a-f]{32})$/);
  return m ? { sid: m[1]!, owner: m[2]! } : null;
}

/** A rate limit that fails open: no binding (local tests) or a limiter error never blocks a visitor. */
async function allowed(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return true;
  }
}
const tooMany = (c: { json: (body: unknown, status: 429, headers: Record<string, string>) => Response }) =>
  c.json({ error: "rate_limited", message: "Too many requests; try again in a minute." }, 429, { "retry-after": "60" });

/**
 * The owner's endpoints (M6, APC 0.10): every state change under /api (the drop, the Allow, Cancel, Revoke, a pin,
 * opening the session) and the page's WebSocket handshake, which is its heartbeat. On top of the session cookie:
 * an `Origin` that is sent must be Pulse's configured public origin (PUBLIC_ORIGIN, never this request's own URL),
 * `Sec-Fetch-Site` must not be cross-site or same-site, and a POST must be `application/json`. A request with
 * neither header is a non-browser client (Pulse for Windows) and is taken on its session.
 */
app.use("/api/*", async (c, next) => {
  if (!isOwnerStateRequest(c.req.raw)) return next();
  const refusal = ownerRequestRefusal(c.req.raw, publicOrigin(c.env, c.req.url));
  if (refusal) return c.json({ error: refusal }, refusal === "json_required" ? 415 : 403);
  return next();
});

/** Public uptime probe without opening a sandbox. */
app.get("/api/health", (c) => c.json({ ok: true }, 200, { "cache-control": "no-store" }));

/**
 * Resume the visitor's sandbox, or open a new one. Every sandbox shows the demo's one world (TIN-621):
 * a `seed` in the body, which docks and old links sent, is ignored.
 */
app.post("/api/session", async (c) => {
  // The body is read and dropped: the page still sends one, and an unread body leaves the connection in a state
  // the local runtime answers the next request on with "fetch failed" (TIN-621, mobile-e2e).
  await c.req.text().catch(() => "");
  const current = session(getCookie(c, COOKIE));
  if (current && (await rpc(c.env, current.sid, (s) => s.isOwner(current.owner)))) {
    return c.json({ sid: current.sid, created: false });
  }
  const loadTest = !!c.env.LOADTEST_KEY && c.req.header("x-apc-loadtest") === c.env.LOADTEST_KEY;
  if (!loadTest && !(await allowed(c.env.NEW_SANDBOX, `ip:${c.req.header("cf-connecting-ip") ?? "unknown"}`))) return tooMany(c);
  const sid = randomHex(16);
  const { owner } = await rpc(c.env, sid, (s) => s.init());
  setCookie(c, COOKIE, `${sid}.${owner}`, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: new URL(c.req.url).protocol === "https:",
    maxAge: Math.floor(SANDBOX_TTL_MS / 1000),
  });
  return c.json({ sid, created: true });
});

/** Everything under /api/s/:sid is the owner's: the cookie must name this sandbox and its owner secret. */
app.use("/api/s/:sid/*", async (c, next) => {
  const current = session(getCookie(c, COOKIE));
  if (!current || current.sid !== c.req.param("sid")) return c.json({ error: "forbidden" }, 403);
  if (!(await allowed(c.env.SANDBOX_CALLS, `s:${current.sid}`))) return tooMany(c);
  if (!(await rpc(c.env, current.sid, (s) => s.isOwner(current.owner)))) return c.json({ error: "sandbox_expired" }, 404);
  c.set("sid", current.sid);
  c.set("owner", current.owner);
  await next();
});

app.get("/api/s/:sid/state", async (c) => c.json(await rpc(c.env, c.var.sid, (s) => s.state())));
/** Start over (TIN-411, Pulse's v2 deploy only): this sandbox's data and cookie go. */
app.post("/api/s/:sid/reset", async (c) => {
  if (!(await rpc(c.env, c.var.sid, (s) => s.reset()))) return c.json({ error: "not_found" }, 404);
  deleteCookie(c, COOKIE, { path: "/" });
  return c.json({ ok: true });
});
/**
 * The demo world's data, for a client that is not this page (TIN-396: Pulse for desktop). The page
 * rebuilds it from DEMO_SEED with the same function; a native client would have to port it. v2 only.
 */
app.get("/api/s/:sid/dataset", async (c) => {
  if (c.env.APC_V2 !== "1") return c.json({ error: "not_found" }, 404);
  return c.json(await rpc(c.env, c.var.sid, (s) => s.dataset()));
});
app.post("/api/s/:sid/view", async (c) => {
  const view = await c.req.json().catch(() => null);
  return c.json(await rpc(c.env, c.var.sid, (s) => s.reportView(view)));
});
app.post("/api/s/:sid/settings", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { name?: string; on?: boolean };
  const { name, on } = body;
  if ((name !== "share_view" && name !== "show_activity") || typeof on !== "boolean") return c.json({ error: "invalid" }, 400);
  await rpc(c.env, c.var.sid, (s) => s.setSetting(name, on));
  return c.json({ ok: true });
});
app.post("/api/s/:sid/pin", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { grant_id?: string; target?: unknown };
  const grantId = body.grant_id;
  if (typeof grantId !== "string") return c.json({ error: "invalid" }, 400);
  const result = await rpc(c.env, c.var.sid, (s) => s.pin(grantId, body.target));
  return c.json(result, result.ok ? 200 : 400);
});
app.post("/api/s/:sid/unpin", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { grant_id?: string };
  const grantId = body.grant_id;
  if (typeof grantId !== "string") return c.json({ error: "invalid" }, 400);
  await rpc(c.env, c.var.sid, (s) => s.unpin(grantId));
  return c.json({ ok: true });
});
app.post("/api/s/:sid/grants/restricted", async (c) => {
  if (!offers(c.env, "direct")) return c.json({ error: "dock_only" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { region?: string };
  const region = (REGIONS as readonly string[]).includes(body.region ?? "") ? (body.region as Region) : "latam";
  const result = await rpc(c.env, c.var.sid, (s) => s.tryAddRestricted(region));
  // The grant itself on success (what clients and the mobile e2e read), { ok: false, error } at the cap.
  return result.ok ? c.json(result.grant) : c.json({ ok: false, error: result.error }, 400);
});
app.post("/api/s/:sid/grants/:id/name", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
  return c.json(await rpc(c.env, c.var.sid, (s) => s.renameGrant(c.req.param("id"), body.name ?? null)));
});
app.post("/api/s/:sid/grants/:id/conflict", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { action?: unknown };
  return c.json(await rpc(c.env, c.var.sid, (s) => s.resolveConflict(c.req.param("id"), body.action)));
});
/** Revoke from the app (APC 0.2, TIN-577): the person cuts an agent, direct or from a dock, at once; the hub is not called. */
app.post("/api/s/:sid/grants/:id/revoke", async (c) => {
  const result = await rpc(c.env, c.var.sid, (s) => s.revokeGrant(c.req.param("id")), 1);
  return c.json(result, result.ok ? 200 : 400);
});
/**
 * Wake on pin for a Grok bot Direct agent (TIN-973, experimental): the person's webhook URL and key, Turn off, Send a
 * test. One try each (a test is one POST, never retried); the sandbox takes only its own Direct grants. The body is
 * never logged.
 */
app.post("/api/s/:sid/grants/:id/wake", async (c) => {
  const body = await c.req.json().catch(() => null);
  const result = await rpc(c.env, c.var.sid, (s) => s.setWake(c.req.param("id"), body), 1);
  return c.json(result, result.ok ? 200 : 400);
});
app.post("/api/s/:sid/grants/:id/wake/clear", async (c) => {
  const result = await rpc(c.env, c.var.sid, (s) => s.clearWake(c.req.param("id")), 1);
  return c.json(result, result.ok ? 200 : 400);
});
app.post("/api/s/:sid/grants/:id/wake/test", async (c) => {
  const result = await rpc(c.env, c.var.sid, (s) => s.testWake(c.req.param("id")), 1);
  return c.json(result, result.ok ? 200 : 400);
});
/**
 * The pin notice's Turn off (TIN-1084, experimental): the owner ends one MCP Events subscription of one of the
 * sandbox's own Direct grants. The route names the subscription by its id only; nothing else is sent or logged.
 */
app.post("/api/s/:sid/grants/:id/events/:sub/off", async (c) => {
  const result = await rpc(c.env, c.var.sid, (s) => s.turnOffEvents(c.req.param("id"), c.req.param("sub")), 1);
  return c.json(result, result.ok ? 200 : 400);
});
app.post("/api/s/:sid/tour", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { action?: unknown };
  return c.json(await rpc(c.env, c.var.sid, (s) => s.tourAction(body.action)));
});
/** APC v2 (TIN-382): pair an agent dropped from a dock; the sandbox refuses it outside Pulse's v2 deploy. */
app.post("/api/s/:sid/hub/pair", async (c) => {
  const body = await c.req.json().catch(() => null);
  // The MCP URL Pulse hands the hub lives on its configured origin, never on this request's (APC 0.10).
  const origin = publicOrigin(c.env, c.req.url);
  if (!origin) return c.json({ ok: false, error: "not_available" }, 400);
  // The native client has its own cookie jar. Opening Connect in a browser would pair a different sandbox.
  const native = /^PulseDesktop\//i.test(c.req.header("user-agent") ?? "");
  const result = await rpc(c.env, c.var.sid, (s) => s.pairHub(c.var.sid, origin, body, false, native), 1);
  return c.json(result, result.ok ? 200 : 400);
});
/** Origin-bound first pairing: only this owner endpoint runs connect-ticket consent. */
app.post("/api/s/:sid/connect/dock", async (c) => {
  const origin = publicOrigin(c.env, c.req.url);
  if (!origin) return c.json({ ok: false, error: "not_available" }, 400);
  const body = await c.req.json().catch(() => null);
  const result = await rpc(c.env, c.var.sid, (s) => s.pairHub(c.var.sid, origin, body, true), 1);
  return c.json(result, result.ok ? 200 : 400);
});
app.get("/connect/dock", (c) => {
  const refusal = profilesRefusal(c.env.APC_PROFILES, "Pulse");
  if (refusal) return refusal;
  if (!offers(c.env, "dock")) return c.json({ error: "not_found" }, 404);
  return dockConnectPage("Pulse");
});

/** Cancel on the waiting card (APC 0.10): revokes a dock grant the dock has not connected to yet, and only then. */
app.post("/api/s/:sid/hub/cancel", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { grant_id?: unknown };
  const grantId = body?.grant_id;
  if (typeof grantId !== "string") return c.json({ ok: false, error: "invalid" }, 400);
  const result = await rpc(c.env, c.var.sid, (s) => s.cancelDockGrant(grantId), 1);
  return c.json(result, result.ok ? 200 : 400);
});
/** A new direct agent (the Direct profile, APC_PROFILES): its own grant and MCP URL. */
app.post("/api/s/:sid/grants/agent", async (c) => {
  if (!offers(c.env, "direct")) return c.json({ error: "dock_only" }, 404);
  const result = await rpc(c.env, c.var.sid, (s) => s.tryAddAgent(), 1);
  return result.ok ? c.json(result.grant) : c.json({ ok: false, error: result.error }, 400);
});
/**
 * The landing hero's agent (TIN-1070): the sandbox's one hero grant, made once and returned on every later call, so an
 * answer lost on the way or a reload never makes a second one. Owner only, like every /api/s/:sid route (M6).
 */
app.post("/api/s/:sid/grants/embed", async (c) => {
  if (!offers(c.env, "direct")) return c.json({ error: "dock_only" }, 404);
  // One attempt, as the former mint route (fix round 2): a retry after a lost reply could land after the owner revoked
  // the grant the first try made, and mint a replacement nobody opened the hero for. The next open recovers a survivor.
  const result = await rpc(c.env, c.var.sid, (s) => s.ensureEmbedGrant(), 1);
  return result.ok && result.grant ? c.json({ ...result.grant, made: result.made === true }) : c.json({ ok: false, error: result.error }, 400);
});
/** apc_link (APC 0.4): the person unlinks an agent shown as one; both grants stay. */
app.post("/api/s/:sid/grants/:id/unlink", async (c) => {
  const result = await rpc(c.env, c.var.sid, (s) => s.unlinkGrant(c.req.param("id")));
  return c.json(result, result.ok ? 200 : 400);
});

app.get("/api/s/:sid/compat.json", async (c) => c.json(await rpc(c.env, c.var.sid, (s) => s.compat())));
app.get("/api/s/:sid/events.jsonl", async (c) =>
  c.body(await rpc(c.env, c.var.sid, (s) => s.eventsJsonl()), 200, { "content-type": "application/x-ndjson" }),
);
app.get("/api/s/:sid/ws", async (c) => {
  const headers = new Headers(c.req.raw.headers);
  headers.set("x-apc-owner", c.var.owner);
  return stubFor(c.env, c.var.sid).fetch(new Request(c.req.raw, { headers }));
});

/**
 * APC v2 (TIN-388): a dock's hub gives back a grant Pulse made for it. The MCP URL is the proof; it must be
 * on Pulse's configured origin. Public, so it answers the same HTTP 200 to anything (M7, APC 0.10: a matching
 * URL, an unknown one, junk, another method, a Pulse that pairs with no dock), and tells no one whether a grant
 * matched. The grant is found by its secret's hash and ends in any state but revoked or ended.
 */
app.all("/apc/revoke", async (c) => {
  const origin = publicOrigin(c.env, c.req.url);
  if (!origin || !offers(c.env, "dock")) return givenBack();
  return handleDockGiveBack(c.req.raw, {
    origin,
    endGrantBySecretHash: async (hash, url) => {
      const m = url.pathname.match(/^\/mcp\/([0-9a-f]{32})\/[0-9a-f]{32}$/);
      if (m) await rpc(c.env, m[1]!, (s) => s.endDockGrantBySecretHash(hash), 1);
    },
  });
});

/** An agent's endpoint: the sandbox checks the grant secret. */
app.all("/mcp/:sid/:secret", async (c) => {
  const sid = c.req.param("sid");
  if (!/^[0-9a-f]{32}$/.test(sid)) return c.json({ error: "not_found" }, 404);
  if (!(await allowed(c.env.SANDBOX_CALLS, `s:${sid}`))) return tooMany(c);
  return stubFor(c.env, sid).fetch(c.req.raw);
});

/**
 * What Pulse is, for a dock and any tool (APC 0.5): its name, the standard, its origin, the profiles it
 * serves, where its MCP URLs live, and its Agents screen, where the person connects an agent directly.
 */
app.get("/.well-known/apc.json", (c) => {
  const profiles = servedProfiles(c.env);
  return apcJsonResponse(apcManifest({ name: "Pulse", origin: new URL(c.req.url).origin, profiles, connect: "/agents", ...(profiles.includes("dock") ? { dockConnect: "/connect/dock" } : {}) }));
});

/**
 * The landing's hero (TIN-1070): one view, its own bundle (embed-hero.html), for a frame on EMBED_PARENT_ORIGIN only. A
 * top-level visit (any Sec-Fetch-Dest but iframe) opens Pulse instead. The page learns which origin to talk to from its
 * <meta name="apc-embed-parent">, filled in here. The asset is fetched extensionless, as Workers Assets serves an HTML
 * file under `auto-trailing-slash` (a 200, not a 307 to that path), and without the visitor's conditional headers, so
 * the answer is always the 200 that carries the hero's policy (a 304 would carry frame-ancestors 'none').
 */
app.get(EMBED_HERO_PATH, async (c) => {
  const dest = c.req.header("sec-fetch-dest");
  if (dest && dest !== "iframe") return c.redirect("/", 302);
  const parent = embedParentOrigin(c.env);
  if (!parent) return c.json({ error: "not_found" }, 404);
  const headers = new Headers(c.req.raw.headers);
  for (const h of ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "if-range", "range"]) headers.delete(h);
  const asset = await c.env.ASSETS.fetch(new Request(new URL("/embed-hero", c.req.url), { method: "GET", headers }));
  if (asset.status !== 200) return asset;
  const html = heroDocument(await asset.text(), embedMessageOrigin(parent, c.req.header("referer")));
  // Not the hero's page (an SPA fallback, a renamed asset): an error that cannot be framed, never the full app.
  if (!html) {
    console.error("Pulse /embed/hero: the asset is not the hero's page (marker or entry missing); answering 500");
    return c.json({ error: "hero_unavailable" }, 500, { "cache-control": "no-store" });
  }
  c.set("heroCsp", embedHeroCsp(embedAncestors(parent)));
  return c.body(html, 200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
});
app.all("/embed/*", (c) => c.json({ error: "not_found" }, 404));

/** No OAuth: the secret in the MCP URL is the grant. A 404 here tells a client to connect directly. */
app.all("/.well-known/*", (c) => c.json({ error: "not_found" }, 404));
app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
app.all("/apc/*", (c) => c.json({ error: "not_found" }, 404));
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;

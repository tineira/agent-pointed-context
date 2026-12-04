/**
 * The pin notice through MCP Events in Pulse (TIN-1084, design v2 § 3–§ 6, § 10): run for real on the Sandbox over Node's
 * SQLite (durableObjectRoom), with Pulse's real WakeBudget as the global budget, the ChatGPT callback stubbed at fetch
 * and checked with the `standardwebhooks` reference library, and the clock mocked. The Grok tests (wake.test.ts) are
 * not touched (I7).
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { durableObjectRoom, installWorkersStandIn } from "@tineira/apc-conformance/workers";
import { demoDataset } from "../src/model/demo-world.ts";
import { extendsSandboxLife, parseCallbackShapes, pinNoticeShapes, takeSandboxVerify, EVENTS_VERIFY_SANDBOX_DAY_MAX, EVENTS_VERIFY_SANDBOX_MINUTE_MAX } from "../src/worker/pin-notice.ts";
import { pinNoticeLine, pinNoticeTitle } from "../src/web/pin-notice-copy.ts";
import { memoryKv } from "@tineira/apc-server";
import { checkCallback } from "@tineira/apc-server/events";
import { HUB, SID } from "./dock-lifecycle.ts";

// The reference library is the server package's own dev dependency (the one its Events tests use), resolved from there.
const { Webhook } = createRequire(new URL("../../../packages/server/package.json", import.meta.url))("standardwebhooks") as {
  Webhook: new (secret: string) => { verify(payload: string, headers: Record<string, string>): unknown };
};

installWorkersStandIn();
const { Sandbox } = await import(new URL("../src/worker/sandbox.ts", import.meta.url).href);
const { WakeBudget } = await import(new URL("../src/worker/wake-budget.ts", import.meta.url).href);

const ORIGIN = "https://pulse.test";
const CALLBACK_HOST = "connectors.api.openai.com";
const SHAPE = `https://${CALLBACK_HOST}/webhook/mcp-events/{hex32}`;
const ON = { EVENTS_PIN_NOTICE: "1", EVENTS_CALLBACK_SHAPES: SHAPE };
const DEPLOY = { APC_V2: "1", HUB_ORIGINS: HUB, PUBLIC_ORIGIN: ORIGIN, APC_PROFILES: "direct,dock" };
const WHSEC = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const callback = (n = 1) => `https://${CALLBACK_HOST}/webhook/mcp-events/${n.toString(16).padStart(32, "0")}`;
const WEBHOOK = "https://api2.cursor.sh/automations/webhook/99c9ef5d-fff0-4abc-9def-0123456789ab";
const ACK = { ok: true, pairing_id: "pr_1", status: "pending", agent: { name: "Agent via dock", icon: null }, pairing_code: "required" };
const customers = demoDataset().customers;
const target = (i = 0) => ({ kind: "customer", id: customers[i]!.id, part: null, params: null });
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

interface Received {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** Pulse's real global budget, with every scope passed through as the RPC stub would. */
function globalBudget(t: TestContext) {
  const room = durableObjectRoom();
  t.after(() => room.db.close());
  const budget = new WakeBudget(room.ctx, {});
  const calls: unknown[][] = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({ take: async (...args: unknown[]) => (calls.push(args), budget.take(...args)) }),
  };
  const verifies = () => Number((room.db.prepare("select coalesce(sum(count), 0) as n from events_days where scope = 'verify'").get() as { n: number } | undefined)?.n ?? 0);
  return { room, budget, namespace, calls, verifies };
}

/** A Pulse sandbox with the pin notice as `env` says, one Direct agent whose client is `client`, and the callback stubbed. */
async function pulse(t: TestContext, options: { env?: Record<string, string>; client?: string } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-04T12:00:00.000Z") });
  const global = globalBudget(t);
  const received: Received[] = [];
  const receiver = { verify: "echo" as "echo" | "wrong", answer: 200, hold: false, aborted: 0, release: () => {} };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url.startsWith(`https://${CALLBACK_HOST}/`)) {
      const text = await request.text();
      const headers = Object.fromEntries(request.headers);
      // Every POST, the verification included, is signed with the subscriber's own secret (Standard Webhooks).
      const body = new Webhook(WHSEC).verify(text, headers) as Record<string, unknown>;
      received.push({ url: request.url, headers, body });
      if (body.type === "verification") return Response.json({ challenge: receiver.verify === "echo" ? body.challenge : "nope" });
      if (receiver.hold) {
        await new Promise<void>((resolve, reject) => {
          receiver.release = resolve;
          init?.signal?.addEventListener("abort", () => {
            receiver.aborted++;
            reject(new Error("aborted"));
          });
        });
      }
      return new Response(null, { status: receiver.answer });
    }
    if (request.url.startsWith("https://api2.cursor.sh/")) return new Response(null, { status: 202 });
    if (request.url === `${HUB}/apc/pair`) return Response.json(ACK);
    return new Response("no", { status: 500 });
  });
  const room = durableObjectRoom();
  t.after(() => room.db.close());
  const sandbox = new Sandbox(room.ctx, { ...DEPLOY, ...(options.env ?? ON), WAKE_BUDGET: global.namespace });
  const { owner } = await sandbox.init();
  const engine = (sandbox as unknown as { events: { idle(): Promise<void> } | null }).events;
  let rpcId = 0;
  /** A Direct agent: its grant and its MCP calls, as its client makes them. */
  const connect = async (name: string, secret?: string) => {
    const grant = secret ? { id: "", secret } : ((await sandbox.addAgentGrant()) as { id: string; secret: string });
    const post = async (body: unknown) => {
      const response: Response = await sandbox.fetch(new Request(`${ORIGIN}/mcp/${SID}/${grant.secret}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) }));
      return response.status === 202 ? null : response.json();
    };
    const rpc = async (method: string, params: Record<string, unknown> = {}) => post({ jsonrpc: "2.0", id: ++rpcId, method, params });
    const initialize = () => rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version: "1.0.0" } });
    const init = await initialize();
    const subscribe = (url = callback(), extra: Record<string, unknown> = {}) =>
      rpc("events/subscribe", { name: "apc.pin", arguments: {}, delivery: { mode: "webhook", url, secret: WHSEC }, ...extra });
    // ChatGPT's unsubscribe: name, arguments and delivery.url only.
    const unsubscribe = (url = callback()) => rpc("events/unsubscribe", { name: "apc.pin", arguments: {}, delivery: { url } });
    const tools = async () => ((await rpc("tools/list")).result.tools as Array<{ name: string }>).map((tool) => tool.name);
    return { id: grant.id, secret: grant.secret, init, rpc, post, initialize, subscribe, unsubscribe, tools };
  };
  const agent = await connect("openai-mcp");
  const pass = async (ms: number) => {
    t.mock.timers.tick(ms);
    await settle();
    await engine?.idle();
    await settle();
    await engine?.idle();
  };
  const kv = (prefix: string) => (room.db.prepare("select key from apc_kv where key like ? order by key").all(`${prefix}%`) as Array<{ key: string }>).map((r) => r.key);
  const expiresAt = () => Number((room.db.prepare("select value from meta where key = 'expires_at'").get() as { value: string }).value);
  const grantState = async (id: string) => ((await sandbox.state()) as { grants: Array<{ id: string; wake_offer: boolean; events: Array<Record<string, unknown>> | null }> }).grants.find((g) => g.id === id)!;
  const events = () => received.filter((r) => r.body.type !== "verification");
  const logged = async (type: string) => String(await sandbox.eventsJsonl()).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((e) => e.type === type);
  /** A dock agent dropped here and paired: its grant id and secret (the page never sees a dock grant's secret). */
  const dockGrant = async () => {
    const drop = { hub: HUB, agent: "ag_dock", ticket: `${"d".repeat(32)}.${"3".repeat(16)}`, target: target() };
    const asked = await sandbox.pairHub(SID, ORIGIN, drop, true);
    const done = await sandbox.pairHub(SID, ORIGIN, { ...drop, consent: asked.consent }, true);
    assert.equal(done.ok, true, done.error);
    const id = done.grant_id as string;
    return { id, secret: String((room.db.prepare("select secret from grants where id = ?").get(id) as { secret: string }).secret) };
  };
  return { sandbox, room, owner, engine, agent, connect, received, receiver, pass, kv, expiresAt, grantState, events, logged, dockGrant, global };
}

// ---- the pieces ----

test("the shape list: the documented format parses to an exact host, a prefix and 32 hex; anything else turns it all off", () => {
  const [shape] = parseCallbackShapes(SHAPE);
  assert.deepEqual({ hostname: shape!.hostname, pathPrefix: shape!.pathPrefix }, { hostname: CALLBACK_HOST, pathPrefix: "/webhook/mcp-events/" });
  assert.ok(checkCallback(callback(), [shape!]));
  for (const url of [callback().toUpperCase(), `${callback()}0`, callback().slice(0, -1), `https://evil.${CALLBACK_HOST}/webhook/mcp-events/${"0".repeat(32)}`, `https://${CALLBACK_HOST}/webhook/mcp-events/${"g".repeat(32)}`]) {
    assert.equal(checkCallback(url, [shape!]), null, url);
  }
  assert.equal(parseCallbackShapes(`${SHAPE}, https://receiver.test/hook/{hex32}`).length, 2);
  for (const raw of [
    "", "   ", undefined, 42, `http://${CALLBACK_HOST}/webhook/{hex32}`, `https://${CALLBACK_HOST}:8443/webhook/{hex32}`,
    `https://${CALLBACK_HOST}/webhook/`, `https://${CALLBACK_HOST}/webhook/{hex32}/more`, `https://${CALLBACK_HOST}/webhook/.*`,
    "https://127.0.0.1/hook/{hex32}", "https://localhost/hook/{hex32}", `https://${CALLBACK_HOST.toUpperCase()}/webhook/{hex32}`,
    `https://user@${CALLBACK_HOST}/webhook/{hex32}`, `https://${CALLBACK_HOST}/webhook/../{hex32}`, `https://${CALLBACK_HOST}.//{hex32}`,
    `${SHAPE},*`, `${SHAPE} https://bad host/{hex32}`,
  ]) assert.deepEqual(parseCallbackShapes(raw), [], String(raw));
  assert.deepEqual(pinNoticeShapes({ EVENTS_PIN_NOTICE: "0", EVENTS_CALLBACK_SHAPES: SHAPE }), []);
  assert.deepEqual(pinNoticeShapes({ EVENTS_PIN_NOTICE: "true", EVENTS_CALLBACK_SHAPES: SHAPE }), []);
  assert.deepEqual(pinNoticeShapes({ EVENTS_CALLBACK_SHAPES: SHAPE }), []);
  assert.deepEqual(pinNoticeShapes({ EVENTS_PIN_NOTICE: "1", EVENTS_CALLBACK_SHAPES: "" }), []);
  assert.equal(pinNoticeShapes(ON).length, 1);
});

test("sandbox life: only a POST carrying tools/call extends it", () => {
  const msg = (method: string) => ({ jsonrpc: "2.0", id: 1, method });
  assert.equal(extendsSandboxLife(msg("tools/call")), true);
  assert.equal(extendsSandboxLife([msg("tools/list"), msg("tools/call")]), true);
  for (const body of [msg("initialize"), msg("tools/list"), msg("events/subscribe"), msg("events/list"), msg("events/unsubscribe"), msg("server/discover"), msg("ping"), { jsonrpc: "2.0", method: "notifications/initialized" }, [msg("initialize"), msg("events/subscribe")], null, "tools/call", { method: 1 }]) {
    assert.equal(extendsSandboxLife(body), false, JSON.stringify(body));
  }
});

test("the sandbox's own verification limit: 3 a minute, 20 a UTC day", () => {
  const kv = memoryKv();
  let now = Date.parse("2026-12-04T12:00:00.000Z");
  let granted = 0;
  for (let minute = 0; minute < 30; minute++, now += 60_000) for (let i = 0; i < 5; i++) if (takeSandboxVerify(kv, now)) granted++;
  assert.equal(EVENTS_VERIFY_SANDBOX_MINUTE_MAX, 3);
  assert.equal(granted, EVENTS_VERIFY_SANDBOX_DAY_MAX);
  assert.equal(takeSandboxVerify(kv, Date.parse("2026-12-05T00:00:00.000Z")), true, "a new day");
  kv.put("pin_notice_verify", "not json");
  assert.equal(takeSandboxVerify(kv, now), true, "an unreadable counter starts again");
  kv.put("pin_notice_verify", JSON.stringify({ minute: "2026-12-05T00:01", minute_count: "x", day: "2026-12-05", day_count: 0 }));
  assert.equal(takeSandboxVerify(kv, Date.parse("2026-12-05T00:01:00.000Z")), false, "a malformed count fails closed");
});

test("the page's copy names the host only, and ChatGPT only for its own host", () => {
  const sub = { id: "sub_0123456789abcdef", host: CALLBACK_HOST, status: "active" as const, created_at: "2026-12-04T12:00:00.000Z", last_at: null, last_outcome: null };
  assert.equal(pinNoticeTitle([sub]), "Pin notice: ChatGPT is watching for your pins (1)");
  assert.equal(pinNoticeTitle([sub, { ...sub, host: "receiver.test" }]), "Pin notice: An agent is watching for your pins (2)");
  assert.equal(pinNoticeLine(sub).host, CALLBACK_HOST);
  assert.equal(pinNoticeLine(sub).last, "No notice sent yet");
});

// ---- Pulse ----

test("subscribe, pin: one signed POST whose data is { v, kind, at }; the page and the log show the host only", async (t) => {
  const p = await pulse(t);
  assert.deepEqual(p.agent.init.result.capabilities.events, {}, "a Direct grant lists events");
  const listed = await p.agent.rpc("events/list");
  assert.equal(listed.result.events[0].name, "apc.pin");
  const sub = await p.agent.subscribe();
  assert.match(sub.result.id, /^sub_[0-9a-f]{16}$/, JSON.stringify(sub));
  assert.equal(sub.result.cursor, null);
  assert.equal(p.received.length, 1, "one verification");
  assert.equal(p.received[0]!.body.type, "verification");

  await p.sandbox.pin(p.agent.id, target());
  await p.pass(2_000);
  const sent = p.events();
  assert.equal(sent.length, 1, "one notice");
  const [event] = sent;
  assert.equal(event!.url, callback());
  assert.equal(event!.headers["x-mcp-subscription-id"], sub.result.id);
  assert.match(event!.headers["webhook-id"]!, /^ev_[0-9a-f]{32}$/);
  assert.equal(event!.body.name, "apc.pin");
  const data = event!.body.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), ["at", "kind", "v"], "I2: exactly { v, kind, at }");
  assert.deepEqual({ v: data.v, kind: data.kind }, { v: 1, kind: "pin" });
  const pinnedAt = (p.room.db.prepare("select pinned_at from agent_focus where grant_id = ?").get(p.agent.id) as { pinned_at: string }).pinned_at;
  assert.equal(data.at, pinnedAt);

  // The owner's card: the host, never the URL, its path or the secret.
  const card = (await p.grantState(p.agent.id)).events!;
  assert.equal(card.length, 1);
  assert.deepEqual(Object.keys(card[0]!).sort(), ["created_at", "host", "id", "last_at", "last_outcome", "status"]);
  assert.equal(card[0]!.host, CALLBACK_HOST);
  assert.equal(card[0]!.last_outcome, "delivered");
  assert.deepEqual(await p.logged("events_subscribed"), [{ ...(await p.logged("events_subscribed"))[0], type: "events_subscribed", grant_id: p.agent.id, host: CALLBACK_HOST }]);
  const everything = JSON.stringify(await p.sandbox.state()) + (await p.sandbox.eventsJsonl()) + JSON.stringify(await p.sandbox.compat());
  for (const secret of ["/webhook/mcp-events", callback().slice(-32), "whsec_", WHSEC.slice(6), "_meta"]) assert.equal(everything.includes(secret), false, secret);

  // A refresh of the same key logs nothing new, and sends nothing until the next pin.
  await p.agent.subscribe();
  assert.equal((await p.logged("events_subscribed")).length, 1);
});

test("_meta on a subscribe is never stored or logged", async (t) => {
  const p = await pulse(t);
  await p.agent.subscribe(callback(), { _meta: { "openai/userLocation": { city: "Valparaíso" }, "openai/subject": "subj_secret" } });
  const stored = JSON.stringify(p.room.db.prepare("select key, value from apc_kv").all()) + JSON.stringify(p.room.db.prepare("select * from events").all());
  for (const word of ["Valpara", "subj_secret", "userLocation", "_meta"]) assert.equal(stored.includes(word), false, word);
});

test("initialize, tools/list and events/* don't extend the sandbox's life; tools/call does", async (t) => {
  const p = await pulse(t);
  const start = p.expiresAt();
  t.mock.timers.tick(60_000);
  await p.agent.initialize();
  await p.agent.rpc("tools/list");
  await p.agent.rpc("events/list");
  await p.agent.subscribe();
  await p.agent.unsubscribe();
  await p.agent.post({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(p.expiresAt(), start, "nothing but a tools/call moved it");
  t.mock.timers.tick(60_000);
  const view = await p.agent.rpc("tools/call", { name: "get_current_view", arguments: {} });
  assert.ok(view.result, JSON.stringify(view));
  assert.equal(p.expiresAt(), start + 120_000, "a tools/call extends it");
});

test("a subscription's life never outlives the sandbox's", async (t) => {
  const p = await pulse(t);
  const sub = await p.agent.subscribe(callback(), { ttlMs: 24 * 3_600_000 });
  assert.equal(Date.parse(sub.result.refreshBefore), p.expiresAt());
});

test("a dock grant lists no events and answers -32601", async (t) => {
  const p = await pulse(t);
  const dock = await p.dockGrant();
  const hub = await p.connect("apc-hub", dock.secret);
  assert.ok(hub.init.result, JSON.stringify(hub.init));
  assert.equal(hub.init.result.capabilities.events, undefined);
  for (const method of ["events/list", "events/subscribe", "events/unsubscribe"]) {
    assert.equal((await hub.rpc(method, { name: "apc.pin", arguments: {}, delivery: { mode: "webhook", url: callback(), secret: WHSEC } })).error?.code, -32601, method);
  }
  assert.equal(p.received.length, 0);
  assert.equal(await p.sandbox.turnOffEvents(dock.id, "sub_0123456789abcdef").then((r: { error?: string }) => r.error), "unknown_grant");
});

test("a client declaring Cursor (Grok Bot) sees events too", async (t) => {
  const p = await pulse(t, { client: "Cursor" });
  const grok = await p.connect("Cursor");
  assert.deepEqual(grok.init.result.capabilities.events, {});
  assert.ok((await grok.subscribe()).result.id);
});

test("one kind per grant, by state: a webhook set refuses subscribe; subscriptions refuse the webhook and its offer", async (t) => {
  const p = await pulse(t);
  const grok = await p.connect("Cursor");
  assert.equal((await p.grantState(grok.id)).wake_offer, true);
  assert.ok((await grok.tools()).includes("wake_on_pin"));
  assert.deepEqual(await p.sandbox.setWake(grok.id, { url: WEBHOOK, key: "test-key-0123456789abcdef" }), { ok: true });
  const refused = await grok.subscribe();
  assert.equal(refused.error?.code, -32026);
  assert.equal(refused.error?.data?.reason, "webhook_set");
  assert.equal(p.received.length, 0, "no verification POST");
  await p.sandbox.clearWake(grok.id);

  const sub = await grok.subscribe();
  assert.ok(sub.result?.id, JSON.stringify(sub));
  assert.deepEqual(await p.sandbox.setWake(grok.id, { url: WEBHOOK, key: "test-key-0123456789abcdef" }), { ok: false, error: "not_offered" });
  assert.equal(p.kv("wake:").length, 0, "no webhook row");
  assert.equal((await p.grantState(grok.id)).wake_offer, false);
  assert.equal((await grok.tools()).includes("wake_on_pin"), false, "no wake_on_pin tool");
  const again = await grok.initialize();
  assert.equal(String(again.result.instructions).includes("Wake on pin"), false, "no instructions line");
  const view = await grok.rpc("tools/call", { name: "get_current_view", arguments: {} });
  assert.equal(view.result.structuredContent?.wake, undefined, "no hint");
  // Once the subscription goes, the offer comes back.
  await grok.unsubscribe();
  assert.equal((await p.grantState(grok.id)).wake_offer, true);
});

test("flag off, or the shape list empty: nothing is listed and events/* answers -32601", async (t) => {
  for (const [name, env] of [
    ["flag absent", { EVENTS_CALLBACK_SHAPES: SHAPE }],
    ["flag 0", { EVENTS_PIN_NOTICE: "0", EVENTS_CALLBACK_SHAPES: SHAPE }],
    ["shapes empty", { EVENTS_PIN_NOTICE: "1", EVENTS_CALLBACK_SHAPES: "" }],
    ["shapes absent", { EVENTS_PIN_NOTICE: "1" }],
    ["shapes malformed", { EVENTS_PIN_NOTICE: "1", EVENTS_CALLBACK_SHAPES: "https://*" }],
  ] as const) await t.test(name, async (t) => {
    const p = await pulse(t, { env });
    assert.equal(p.agent.init.result.capabilities.events, undefined);
    assert.equal((await p.agent.rpc("events/list")).error?.code, -32601);
    assert.equal((await p.agent.subscribe()).error?.code, -32601);
    assert.equal(p.received.length, 0);
    assert.equal((await p.grantState(p.agent.id)).events, null);
    await p.sandbox.pin(p.agent.id, target());
    await p.pass(5_000);
    assert.equal(p.received.length, 0);
  });
});

test("the tools and instructions are the same with the pin notice off as on", async (t) => {
  const on = await pulse(t);
  const onTools = await on.agent.tools();
  const onInstructions = on.agent.init.result.instructions;
  t.mock.reset();
  const off = await pulse(t, { env: {} });
  assert.deepEqual(await off.agent.tools(), onTools);
  assert.equal(off.agent.init.result.instructions, onInstructions);
  const { events: _events, ...rest } = on.agent.init.result.capabilities;
  assert.deepEqual(off.agent.init.result.capabilities, rest);
});

test("ChatGPT's unsubscribe (name, arguments, delivery.url only) ends the subscription; a pin then sends nothing", async (t) => {
  const p = await pulse(t);
  await p.agent.subscribe();
  assert.deepEqual((await p.agent.unsubscribe()).result, {});
  assert.equal(p.kv("events_sub:").length, 0);
  assert.equal((await p.agent.unsubscribe()).error?.code, -32023);
  await p.sandbox.pin(p.agent.id, target());
  await p.pass(5_000);
  assert.equal(p.events().length, 0);
});

test("Turn off ends one subscription of the sandbox's own Direct grant, and only that", async (t) => {
  const p = await pulse(t);
  const a = await p.agent.subscribe(callback(1));
  const b = await p.agent.subscribe(callback(2));
  const other = await p.connect("openai-mcp");
  const c = await other.subscribe(callback(3));
  assert.equal((await p.sandbox.turnOffEvents(other.id, a.result.id)).error, "unknown_subscription", "another grant's id");
  for (const bad of ["sub_xyz", "", "../x", `${a.result.id}0`]) assert.equal((await p.sandbox.turnOffEvents(p.agent.id, bad)).error, "unknown_subscription", bad);
  assert.equal((await p.sandbox.turnOffEvents("g_nope", a.result.id)).error, "unknown_grant");
  assert.deepEqual(await p.sandbox.turnOffEvents(p.agent.id, a.result.id), { ok: true });
  assert.deepEqual((await p.grantState(p.agent.id)).events!.map((s) => s.id), [b.result.id]);
  assert.deepEqual((await p.grantState(other.id)).events!.map((s) => s.id), [c.result.id]);
  await p.sandbox.pin(p.agent.id, target());
  await p.pass(2_000);
  assert.deepEqual(p.events().map((e) => e.url), [callback(2)], "only the one left");
});

test("the owner's Turn off route goes through the Worker with the session cookie", async (t) => {
  const p = await pulse(t);
  const sub = await p.agent.subscribe();
  const { default: worker } = await import(new URL("../src/worker/index.ts", import.meta.url).href);
  const off = (cookie: string) => worker.fetch(new Request(`${ORIGIN}/api/s/${SID}/grants/${p.agent.id}/events/${sub.result.id}/off`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: ORIGIN },
    body: "{}",
  }), { ...DEPLOY, ...ON, SANDBOX: { idFromName: (name: string) => name, get: () => p.sandbox } });
  assert.equal((await off(`apc_session=${SID}.${"0".repeat(32)}`)).status, 404, "not the owner");
  assert.equal(p.kv("events_sub:").length, 1);
  const response = await off(`apc_session=${SID}.${p.owner}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(p.kv("events_sub:").length, 0);
});

test("each ending purges: revoke, Start over, expiry and Turn off, with a POST in flight aborted", async (t) => {
  for (const ending of ["revoke", "start over", "expiry", "turn off"] as const) await t.test(ending, async (t) => {
    const p = await pulse(t);
    const sub = await p.agent.subscribe();
    p.receiver.hold = true;
    await p.sandbox.pin(p.agent.id, target());
    t.mock.timers.tick(2_000);
    await settle();
    assert.equal(p.events().length, 1, "the POST is in flight");
    if (ending === "revoke") await p.sandbox.revokeGrant(p.agent.id);
    if (ending === "start over") await p.sandbox.reset();
    if (ending === "expiry") {
      t.mock.timers.tick(6 * 3_600_000);
      await p.sandbox.alarm();
    }
    if (ending === "turn off") await p.sandbox.turnOffEvents(p.agent.id, sub.result.id);
    assert.equal(p.receiver.aborted, 1, "the POST in flight was cut");
    assert.deepEqual(p.kv("events_sub:"), [], "no subscription row");
    if (ending !== "turn off") assert.deepEqual(p.kv("events_wake:"), [], "no schedule");
    await p.pass(30_000);
    assert.equal(p.events().length, 1, "nothing more was sent, no retry");
  });
});

test("a revoke during the verification leaves no row", async (t) => {
  const p = await pulse(t);
  let release!: (allowed: boolean) => void;
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  t.mock.method(p.global.namespace, "get", () => ({ take: () => {
    reached();
    return new Promise<boolean>((resolve) => { release = resolve; });
  } }));
  const answer = p.agent.subscribe();
  await waiting;
  await p.sandbox.revokeGrant(p.agent.id);
  release(true);
  const result = await answer;
  assert.ok(result.error, JSON.stringify(result));
  assert.equal(p.received.length, 0, "no verification POST");
  assert.deepEqual(p.kv("events_sub:"), []);
});

test("a flood of subscribes from one sandbox can't use up the global verification bucket", async (t) => {
  const p = await pulse(t);
  p.receiver.verify = "wrong";
  const agents = [p.agent, await p.connect("openai-mcp"), await p.connect("openai-mcp")];
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) codes.push((await agents[i % 3]!.subscribe(callback(i + 1))).error?.code);
  assert.equal(p.global.verifies(), EVENTS_VERIFY_SANDBOX_MINUTE_MAX, "only the sandbox's 3 reached the global bucket");
  assert.equal(p.received.length, EVENTS_VERIFY_SANDBOX_MINUTE_MAX);
  assert.deepEqual(codes.filter((c) => c === -32015).length, EVENTS_VERIFY_SANDBOX_MINUTE_MAX, "challenge_failed for the ones verified");
  assert.deepEqual(codes.filter((c) => c === -32025).length, 12 - EVENTS_VERIFY_SANDBOX_MINUTE_MAX, "the rest refused with the limit");
  // Across a day: never more than 20 from this sandbox.
  for (let minute = 0; minute < 20; minute++) {
    t.mock.timers.tick(60_000);
    for (let i = 0; i < 3; i++) await agents[i]!.subscribe(callback(100 + minute * 3 + i));
  }
  assert.equal(p.global.verifies(), EVENTS_VERIFY_SANDBOX_DAY_MAX);
  assert.ok(p.global.calls.every((args) => args[0] === "verify" || args[0] === "events"), "never Grok's counter");
});

test("an Events delivery takes the global events slot, never Grok's", async (t) => {
  const p = await pulse(t);
  await p.agent.subscribe();
  await p.sandbox.pin(p.agent.id, target());
  await p.pass(2_000);
  assert.equal(p.events().length, 1);
  assert.deepEqual(p.global.calls.map((args) => args[0]), ["verify", "events"]);
  assert.equal(Number((p.global.room.db.prepare("select count(*) as n from wake_days").get() as { n: number }).n), 0, "Grok's table untouched");
});

test("a pin already read by a call in flight sends nothing", async (t) => {
  const p = await pulse(t);
  await p.agent.subscribe();
  await p.sandbox.pin(p.agent.id, target());
  t.mock.timers.tick(500);
  await p.agent.rpc("tools/call", { name: "get_current_view", arguments: {} });
  await p.pass(5_000);
  assert.equal(p.events().length, 0);
});

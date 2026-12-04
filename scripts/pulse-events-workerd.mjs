#!/usr/bin/env node
/**
 * The pin notice through MCP Events in workerd (TIN-1084, design v2 § 10; closes TIN-1366 item 7): built Pulse, its
 * shipped Worker config and SQLite Durable Objects, with the pin notice turned on in this test's config only
 * (`EVENTS_PIN_NOTICE` "1", a shape naming the fixture receiver, scripts/lib/dock-workerd.mjs). The fixture receiver
 * (apps/demo/test/workerd/events-receiver.mjs) checks every POST with the `standardwebhooks` reference library and
 * echoes the challenge. Pulse's outbound fetch reaches it through Miniflare's outboundService (the `internet` router),
 * not the network.
 *
 *   a sandbox and a Direct agent → initialize lists `events` → events/subscribe (a signed verification, echoed)
 *   → a pin → one signed event POST whose data is { v, kind, at } → the owner's state shows the host only →
 *   events/unsubscribe (ChatGPT's shape) → a pin sends nothing → subscribe again → Turn off (the owner's route)
 *
 * Exercises in the real runtime what Node tests can't: the BYOB read of the challenge, `redirect: "manual"`, the abort
 * signals, `node:crypto` signing under nodejs_compat and the engine's timers. Needs `pnpm build` first.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { startWorkerd } from "./lib/dock-workerd.mjs";

const PULSE = "https://pulse.apc.tineira.com";
const WHSEC = `whsec_${randomBytes(32).toString("base64")}`;
const CALLBACK = `https://receiver.test/hook/${randomBytes(16).toString("hex")}`;
const STEP_MS = 15_000;

const runtime = await startWorkerd({ pinNotice: { whsec: WHSEC } });
let checks = 0;
const ok = (value, message) => {
  assert.ok(value, message);
  checks++;
};
const equal = (actual, expected, message) => {
  assert.deepEqual(actual, expected, message);
  checks++;
};
/** Wait for a condition, polling, with a deadline: never a fixed sleep before an assertion (T7). */
async function until(what, read, ms = STEP_MS) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${ms / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

try {
  let cookie = "";
  const call = async (path, { method = "GET", body } = {}) => {
    const headers = { accept: "application/json" };
    if (cookie) headers.cookie = cookie;
    if (method !== "GET") Object.assign(headers, { "content-type": "application/json", origin: PULSE, "sec-fetch-site": "same-origin" });
    const response = await runtime.send(`${PULSE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(STEP_MS) });
    for (const c of response.headers.getSetCookie()) cookie = c.split(";")[0];
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
  const log = async () => (await runtime.send("https://receiver.test/log", { signal: AbortSignal.timeout(STEP_MS) })).json();

  const session = await call("/api/session", { method: "POST", body: {} });
  equal(session.status, 200, "a sandbox opens");
  const base = `/api/s/${session.json.sid}`;
  const agent = await call(`${base}/grants/agent`, { method: "POST", body: {} });
  ok(agent.json?.id && agent.json?.secret, "a Direct agent");
  const mcpUrl = `${PULSE}/mcp/${session.json.sid}/${agent.json.secret}`;
  let id = 0;
  const rpc = async (method, params = {}) => {
    const response = await runtime.send(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(STEP_MS),
    });
    assert.equal(response.status, 200, `${method}: HTTP ${response.status}`);
    return response.json();
  };

  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "openai-mcp", version: "1.0.0" } });
  equal(init.result?.capabilities?.events, {}, "initialize lists events");
  const list = await rpc("events/list");
  equal(list.result?.events?.map((e) => e.name), ["apc.pin"], "events/list has apc.pin");

  const subscribe = () => rpc("events/subscribe", { name: "apc.pin", arguments: {}, delivery: { mode: "webhook", url: CALLBACK, secret: WHSEC } });
  const sub = await subscribe();
  ok(/^sub_[0-9a-f]{16}$/.test(sub.result?.id ?? ""), `events/subscribe answers an id (${JSON.stringify(sub.error ?? null)})`);
  const afterVerify = await log();
  equal(afterVerify.map((r) => [r.type, r.signed]), [["verification", true]], "one signed verification, echoed");

  const customers = (await call(`${base}/dataset`)).json?.customers;
  ok(Array.isArray(customers) && customers.length > 0, "the demo world");
  const pin = async () => call(`${base}/pin`, { method: "POST", body: { grant_id: agent.json.id, target: { kind: "customer", id: customers[0].id, part: null, params: null } } });
  const pinned = await pin();
  equal(pinned.json?.ok, true, "a pin");
  const events = await until("the event POST", async () => {
    const got = (await log()).filter((r) => r.type === "event");
    return got.length ? got : null;
  });
  equal(events.length, 1, "one event POST");
  const [event] = events;
  ok(event.signed, "signed (standardwebhooks verify)");
  equal(event.subscription, sub.result.id, "X-MCP-Subscription-Id");
  equal(event.body.name, "apc.pin", "the event's name");
  equal(Object.keys(event.body.data).sort(), ["at", "kind", "v"], "data is { v, kind, at }");
  equal([event.body.data.v, event.body.data.kind], [1, "pin"], "v 1, kind pin");
  // The engine stamps the pin when Pulse tells it (EventsEngine.demand, right after the pin is stored): the same moment,
  // within the few milliseconds between the two clock reads.
  ok(Math.abs(Date.parse(event.body.data.at) - Date.parse(pinned.json.pin.pinned_at)) < 1_000, "at is the pin's time");

  const state = await call(`${base}/state`);
  const card = state.json.grants.find((g) => g.id === agent.json.id).events;
  equal(card.map((s) => s.host), ["receiver.test"], "the owner sees the host only");
  ok(!JSON.stringify(state.json).includes(CALLBACK.slice(-32)) && !JSON.stringify(state.json).includes("whsec_"), "no URL path or secret in the state");
  const events_jsonl = await runtime.send(`${PULSE}${base}/events.jsonl`, { headers: { cookie }, signal: AbortSignal.timeout(STEP_MS) }).then((r) => r.text());
  ok(events_jsonl.includes('"events_subscribed"') && events_jsonl.includes('"host":"receiver.test"') && !events_jsonl.includes(CALLBACK.slice(-32)), "events_subscribed logs the host only");

  // ChatGPT's unsubscribe: name, arguments and delivery.url only.
  const unsub = await rpc("events/unsubscribe", { name: "apc.pin", arguments: {}, delivery: { url: CALLBACK } });
  equal(unsub.result, {}, "events/unsubscribe");
  const gone = await call(`${base}/state`);
  equal(gone.json.grants.find((g) => g.id === agent.json.id).events, [], "no subscription left");
  await pin();
  // A notice would be due 2 s after the pin (settle) or 15 s after the last one (gap): wait past both.
  await new Promise((resolve) => setTimeout(resolve, 17_000));
  equal((await log()).filter((r) => r.type === "event").length, 1, "a pin after unsubscribe sends nothing");

  const again = await subscribe();
  ok(again.result?.id === sub.result.id, "subscribe again: the same id");
  const off = await call(`${base}/grants/${agent.json.id}/events/${again.result.id}/off`, { method: "POST", body: {} });
  equal([off.status, off.json], [200, { ok: true }], "Turn off");
  equal((await call(`${base}/state`)).json.grants.find((g) => g.id === agent.json.id).events, [], "Turn off removes it");
  equal((await log()).filter((r) => !r.signed).length, 0, "every POST Pulse sent was signed");

  await call(`${base}/reset`, { method: "POST" });
  console.log(`Pulse pin notice in workerd: passed (${checks} checks)`);
} finally {
  await runtime.stop();
}

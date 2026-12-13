/**
 * EventsEngine (TIN-1083, experimental): pin notices over MCP Events, run for real over `sqlKv` on Node's SQLite, with
 * the clock and timers mocked, a fake host, and a fake callback receiver that checks every signature with the
 * `standardwebhooks` reference library.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Webhook } from "standardwebhooks";
import {
  EVENTS_DAY_MAX, EVENTS_DEFER_MAX_MS, EVENTS_GAP_MS, EVENTS_RETRY_MS, EVENTS_SETTLE_MS, EVENTS_SUSPEND_AFTER,
  EVENTS_VERIFIED_MS, EventsEngine, EventsInflight, eventsOutcome, kvEventsStore, liveEventSubscriptions, PIN_EVENT,
  type EventsEngineOptions, type EventsOpenCallbacks,
  type EventsHost, type EventsRow, type PinEventKind,
} from "../src/events-entry.ts";
import { kvWakeStore, sqlKv } from "../src/index.ts";

const HOST = "connectors.api.openai.com";
const PREFIX = "/webhook/mcp-events/";
const shapes = [{ hostname: HOST, pathPrefix: PREFIX, pathSuffix: /[a-fA-F0-9]{32}/ }];
const callback = (n: number) => `https://${HOST}${PREFIX}${n.toString(16).padStart(32, "0")}`;
const bytes = (fill: number) => Buffer.alloc(32, fill);
const whsec = (fill: number) => `whsec_${bytes(fill).toString("base64")}`;
const GRANT = "grant_a";
const HASH = "a".repeat(64);
const START = Date.parse("2026-12-03T12:00:00.000Z");

interface Received {
  /** When the receiver got it (the mocked clock). */
  time: number;
  url: string;
  sub: string;
  eventId: string;
  timestamp: string;
  body: { eventId: string; name: string; timestamp: string; data: Record<string, unknown>; cursor: null };
}

function barrier() {
  let open!: () => void;
  const reached = new Promise<void>((resolve) => { open = resolve; });
  return { reached, open };
}

function setup(t: TestContext, options: Partial<EventsEngineOptions> = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: START });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kv = sqlKv({ exec: (query, ...bindings) => {
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows };
  } });
  const inflight = new EventsInflight();
  const store = kvEventsStore(kv, inflight);
  const state = {
    alive: true, hash: HASH, live: true, deferred: false, slot: true as boolean | (() => boolean | Promise<boolean>),
    readAt: -Infinity, changed: 0,
  };
  const slots: string[] = [];
  const knowns: boolean[] = [];
  const host: EventsHost = {
    alive: () => state.alive,
    holds: (_grant, hash) => hash === state.hash,
    live: () => state.live,
    covered: (_grant, _source, pendingAt) => state.readAt > pendingAt,
    deferred: () => state.deferred,
    takeSlot: (scope, callback) => {
      slots.push(scope);
      knowns.push(callback.known);
      return typeof state.slot === "function" ? state.slot() : state.slot;
    },
    arm: async () => {},
    changed: () => void state.changed++,
  };
  const engine = new EventsEngine(store, host, { shapes, sharedScope: "events:sandbox", ...options });

  const received: Received[] = [];
  const receiver = { status: 200 as number | (() => Promise<Response> | Response), signals: [] as AbortSignal[] };
  const keys = new Map<string, number>();
  const fetcher = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const fill = keys.get(url);
    assert.ok(fill !== undefined, `POST to an unknown URL: ${url}`);
    assert.equal(init?.redirect, "manual");
    assert.ok(init?.signal instanceof AbortSignal);
    receiver.signals.push(init.signal);
    const headers = new Headers(init.headers);
    // The reference library checks the signature and the timestamp against the (mocked) clock.
    const body = new Webhook(whsec(fill)).verify(String(init.body), Object.fromEntries(headers)) as Received["body"];
    received.push({ time: Date.now(), url, sub: headers.get("x-mcp-subscription-id")!, eventId: headers.get("webhook-id")!, timestamp: headers.get("webhook-timestamp")!, body });
    const answer = receiver.status;
    return typeof answer === "number" ? new Response(null, { status: answer }) : answer();
  });

  /** A subscription as `events/subscribe` leaves it: verified now, active, refresh in 24 h. */
  function subscribe(n: number, more: Partial<EventsRow> = {}) {
    const now = Date.now();
    keys.set(more.url ?? callback(n), n);
    const id = `sub_${n.toString(16).padStart(16, "0")}`;
    store.upsert(GRANT, id, {
      gen: crypto.randomUUID(), url: callback(n), name: PIN_EVENT, args: {}, secret_bytes: bytes(n), grant_secret_hash: HASH,
      verified_at: now, created_at: now + n, refresh_before: now + EVENTS_VERIFIED_MS, status: "active",
      last_at: null, last_outcome: null, last_code: null, fails: 0, ...more,
    });
    return id;
  }

  /** Move the clock and let what the timers started finish. */
  async function advance(ms: number) {
    t.mock.timers.tick(ms);
    await engine.idle();
  }

  const pin = (kind: PinEventKind = "pin") => engine.demand(GRANT, kind, "source_1");
  t.after(() => engine.stopAll());
  return { kv, store, inflight, state, slots, knowns, engine, received, receiver, fetcher, subscribe, advance, pin };
}

test("a burst within 15 s gives one notice per subscription, signed, with data exactly { v, kind, at }", async (t) => {
  const s = setup(t);
  const first = s.subscribe(2);
  const second = s.subscribe(1, { created_at: START - 10 });
  s.pin();
  const pinnedAt = Date.now();
  await s.advance(500);
  s.pin("page_reading");
  await s.advance(1_000);
  s.pin("page_reading");
  const lastPin = Date.now();
  await s.advance(EVENTS_SETTLE_MS);
  assert.equal(s.received.length, 2);
  // Oldest subscription first, one event id for the whole fan-out.
  assert.deepEqual(s.received.map((r) => r.sub), [second, first]);
  assert.deepEqual(s.received.map((r) => r.url), [callback(1), callback(2)]);
  assert.equal(s.received[0]!.eventId, s.received[1]!.eventId);
  assert.match(s.received[0]!.eventId, /^ev_[0-9a-f]{32}$/);
  for (const { body } of s.received) {
    assert.deepEqual(Object.keys(body), ["eventId", "name", "timestamp", "data", "cursor"]);
    assert.deepEqual(Object.keys(body.data), ["v", "kind", "at"]);
    assert.deepEqual(body.data, { v: 1, kind: "page_reading", at: new Date(lastPin).toISOString() });
    assert.equal(body.name, PIN_EVENT);
    assert.equal(body.cursor, null);
  }
  assert.ok(lastPin > pinnedAt);
  assert.deepEqual(s.slots, ["events", "events"]);
  assert.equal(s.store.get(GRANT, first)?.last_outcome, "delivered");

  // More pins inside the gap wait for it; once the agent has read the pin, nothing goes.
  const sentAt = Date.now();
  s.pin();
  await s.advance(5_000);
  s.pin();
  await s.advance(EVENTS_GAP_MS - 5_000 - 1);
  assert.equal(s.received.length, 2, "nothing before the gap has passed");
  s.state.readAt = Date.now();
  await s.advance(1);
  assert.equal(Date.now(), sentAt + EVENTS_GAP_MS);
  assert.equal(s.received.length, 2, "a pin already read means no POST");
  assert.equal(s.engine.nextDue(), null);
});

test("without a read, the next notice goes when the gap has passed", async (t) => {
  const s = setup(t);
  s.subscribe(1);
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  const sentAt = Date.now();
  s.pin();
  await s.advance(EVENTS_GAP_MS - 1);
  assert.equal(s.received.length, 1);
  await s.advance(1);
  assert.equal(s.received.length, 2);
  assert.equal(Date.now(), sentAt + EVENTS_GAP_MS);
  assert.notEqual(s.received[0]!.eventId, s.received[1]!.eventId);
});

test("a pin already read means no POST, and no subscription means nothing is scheduled", async (t) => {
  const s = setup(t);
  s.pin();
  assert.equal(s.engine.nextDue(), null, "no subscription, no schedule");
  s.subscribe(1);
  s.pin();
  s.state.readAt = Date.now() + 1;
  await s.advance(EVENTS_SETTLE_MS);
  assert.equal(s.received.length, 0);
  assert.equal(s.slots.length, 0, "a covered pin takes no slot");
});

test("one retry at +10 s with the same eventId and a fresh signature; then the outcome is written once", async (t) => {
  const s = setup(t);
  const id = s.subscribe(1);
  for (const [answer, outcome] of [[503, "dropped"], [429, "delivered"], [425, "delivered"], ["network", "delivered"]] as const) {
    s.received.length = 0;
    let calls = 0;
    s.receiver.status = () => {
      calls++;
      if (calls === 1) {
        if (answer === "network") throw new TypeError("fetch failed");
        return new Response(null, { status: answer });
      }
      return new Response(null, { status: outcome === "delivered" ? 202 : 500 });
    };
    s.pin();
    await s.advance(EVENTS_GAP_MS);
    assert.equal(s.received.length, 1, String(answer));
    await s.advance(EVENTS_RETRY_MS - 1);
    assert.equal(s.received.length, 1, "not before +10 s");
    await s.advance(1);
    assert.equal(s.received.length, 2, "exactly one retry");
    assert.equal(s.received[1]!.eventId, s.received[0]!.eventId);
    assert.equal(Number(s.received[1]!.timestamp) - Number(s.received[0]!.timestamp), EVENTS_RETRY_MS / 1000);
    await s.advance(EVENTS_RETRY_MS * 3);
    assert.equal(s.received.length, 2, "never a second retry");
    assert.equal(s.store.get(GRANT, id)?.last_outcome, outcome);
  }
  assert.equal(s.store.get(GRANT, id)?.fails, 0);
});

test("410, 413, a redirect or any other answer is dropped with no retry", async (t) => {
  const s = setup(t);
  const id = s.subscribe(1);
  for (const status of [410, 413, 400, 404, 302]) {
    s.received.length = 0;
    s.receiver.status = status === 302 ? () => Response.redirect("https://elsewhere.test/", 302) : status;
    s.pin();
    await s.advance(EVENTS_GAP_MS + EVENTS_RETRY_MS * 2);
    assert.equal(s.received.length, 1, String(status));
    assert.equal(s.store.get(GRANT, id)?.last_outcome, "dropped");
  }
  assert.equal(eventsOutcome(null), "retry");
  assert.equal(eventsOutcome({ status: 0, type: "opaqueredirect", redirected: false }), "dropped");
});

test("a newer pin replaces a pending retry, and a retry of a read pin is dropped", async (t) => {
  const s = setup(t);
  const id = s.subscribe(1);
  s.receiver.status = 503;
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  assert.equal(s.received.length, 1);
  // A new pin while the retry waits: the retry goes, the new notice replaces it.
  await s.advance(1_000);
  s.receiver.status = 200;
  s.pin();
  await s.advance(EVENTS_RETRY_MS);
  assert.equal(s.received.length, 1, "the retry was replaced");
  await s.advance(EVENTS_GAP_MS);
  assert.equal(s.received.length, 2);
  assert.notEqual(s.received[1]!.eventId, s.received[0]!.eventId, "the new notice is a new event");
  assert.equal(s.store.get(GRANT, id)?.last_outcome, "delivered");
  await s.advance(EVENTS_RETRY_MS * 2);
  assert.equal(s.received.length, 2);

  // A retry whose pin the agent read meanwhile is dropped.
  s.receiver.status = 500;
  s.pin();
  await s.advance(EVENTS_GAP_MS);
  assert.equal(s.received.length, 3);
  s.state.readAt = Date.now();
  await s.advance(EVENTS_RETRY_MS);
  assert.equal(s.received.length, 3, "the read pin's retry is dropped");
  assert.equal(s.engine.nextDue(), null);
});

test("a revoke or rotation between the slot and fetch sends nothing, also between two subscriptions of one fan-out", async (t) => {
  for (const change of ["revoke", "rotate"] as const) {
    await t.test(change, async (t) => {
      const s = setup(t);
      s.subscribe(1);
      s.subscribe(2);
      const held = barrier();
      const release = barrier();
      s.state.slot = () => {
        held.open();
        return release.reached.then(() => true);
      };
      s.pin();
      t.mock.timers.tick(EVENTS_SETTLE_MS);
      await held.reached;
      if (change === "revoke") s.state.alive = false;
      else s.state.hash = "b".repeat(64);
      release.open();
      await s.engine.idle();
      assert.equal(s.fetcher.mock.callCount(), 0);
    });
    await t.test(`${change} between two subscriptions`, async (t) => {
      const s = setup(t);
      s.subscribe(1);
      s.subscribe(2);
      const second = barrier();
      const release = barrier();
      s.state.slot = () => {
        if (s.slots.length === 1) return true;
        second.open();
        return release.reached.then(() => true);
      };
      s.pin();
      t.mock.timers.tick(EVENTS_SETTLE_MS);
      await second.reached;
      assert.equal(s.fetcher.mock.callCount(), 1, "the first subscription's POST went");
      if (change === "revoke") s.state.alive = false;
      else s.state.hash = "b".repeat(64);
      release.open();
      await s.engine.idle();
      assert.equal(s.fetcher.mock.callCount(), 1, "the second sends nothing");
      assert.deepEqual(s.received.map((r) => r.url), [callback(1)]);
    });
  }
});

test("a resubscribe, a suspended, expired, unverified or off-shape row between the slot and fetch sends nothing", async (t) => {
  const changes: Array<[string, (s: ReturnType<typeof setup>, id: string) => void]> = [
    ["new gen", (s, id) => s.store.upsert(GRANT, id, { ...s.store.get(GRANT, id)!, gen: crypto.randomUUID() })],
    ["suspended", (s, id) => s.store.upsert(GRANT, id, { ...s.store.get(GRANT, id)!, status: "suspended" })],
    ["expired", (s, id) => s.store.upsert(GRANT, id, { ...s.store.get(GRANT, id)!, refresh_before: Date.now() })],
    ["verified over 24 h ago", (s, id) => s.store.upsert(GRANT, id, { ...s.store.get(GRANT, id)!, verified_at: Date.now() - EVENTS_VERIFIED_MS })],
    ["URL off the pinned shape", (s, id) => s.store.upsert(GRANT, id, { ...s.store.get(GRANT, id)!, url: callback(1).replace(HOST, "elsewhere.test") })],
    ["removed", (s, id) => s.store.remove(GRANT, id)],
    ["source gone", (s) => { s.state.live = false; }],
    ["covered", (s) => { s.state.readAt = Date.now(); }],
  ];
  for (const [name, change] of changes) {
    await t.test(name, async (t) => {
      const s = setup(t);
      const id = s.subscribe(1);
      const held = barrier();
      const release = barrier();
      s.state.slot = () => {
        held.open();
        return release.reached.then(() => true);
      };
      s.pin();
      t.mock.timers.tick(EVENTS_SETTLE_MS);
      await held.reached;
      change(s, id);
      release.open();
      await s.engine.idle();
      assert.equal(s.fetcher.mock.callCount(), 0);
    });
  }
});

test("five consecutive failed events suspend the subscription", async (t) => {
  const s = setup(t);
  const id = s.subscribe(1);
  s.receiver.status = 400;
  for (let i = 1; i <= EVENTS_SUSPEND_AFTER; i++) {
    s.pin();
    await s.advance(EVENTS_GAP_MS);
    const row = s.store.get(GRANT, id)!;
    assert.equal(row.fails, i);
    assert.equal(row.status, i < EVENTS_SUSPEND_AFTER ? "active" : "suspended");
    assert.equal(row.last_code, 400);
  }
  assert.deepEqual(s.engine.view(GRANT).map((v) => v.status), ["suspended"]);
  s.pin();
  await s.advance(EVENTS_GAP_MS);
  assert.equal(s.received.length, EVENTS_SUSPEND_AFTER, "a suspended subscription gets nothing");
});

test("a late outcome for an old gen doesn't count and gets no retry", async (t) => {
  // A re-subscribe (new gen) while an old POST is in flight: its answer lands nowhere.
  for (const status of [400, 500]) {
    await t.test(String(status), async (t) => {
      const s = setup(t);
      const sub = s.subscribe(1);
      const answered = barrier();
      const respond = barrier();
      s.receiver.status = () => {
        answered.open();
        return respond.reached.then(() => new Response(null, { status }));
      };
      s.pin();
      t.mock.timers.tick(EVENTS_SETTLE_MS);
      await answered.reached;
      const fresh = crypto.randomUUID();
      s.store.upsert(GRANT, sub, { ...s.store.get(GRANT, sub)!, gen: fresh, fails: EVENTS_SUSPEND_AFTER - 1 });
      respond.open();
      await s.engine.idle();
      const row = s.store.get(GRANT, sub)!;
      assert.equal(row.gen, fresh);
      assert.equal(row.fails, EVENTS_SUSPEND_AFTER - 1, "the old gen's failure is not counted");
      assert.equal(row.status, "active");
      assert.equal(row.last_outcome, null);
      assert.equal(s.engine.nextDue(), null, "no retry is queued");
      await s.advance(EVENTS_RETRY_MS * 2);
      assert.equal(s.received.length, 1);
    });
  }
});

test("purge during an in-flight POST aborts it and writes no outcome; stopAll does the same", async (t) => {
  for (const stop of ["purge", "stopAll", "store from another request"] as const) {
    await t.test(stop, async (t) => {
      const s = setup(t);
      const id = s.subscribe(1);
      const saved = s.store.get(GRANT, id)!;
      const answered = barrier();
      const respond = barrier();
      s.receiver.status = () => {
        answered.open();
        return respond.reached.then(() => new Response(null, { status: 500 }));
      };
      s.pin();
      t.mock.timers.tick(EVENTS_SETTLE_MS);
      await answered.reached;
      if (stop === "purge") s.engine.purge(GRANT);
      else if (stop === "stopAll") s.engine.stopAll();
      else kvEventsStore(s.kv, s.inflight).purge(GRANT);
      assert.equal(s.receiver.signals[0]?.aborted, true, "the POST is aborted synchronously");
      if (stop !== "stopAll") {
        assert.deepEqual(s.store.list(GRANT), []);
        assert.equal(s.store.schedule(GRANT), null, "the schedule row went");
        // Put the very same row back: the aborted POST must still not write onto it.
        s.store.upsert(GRANT, id, saved);
      }
      respond.open();
      await s.engine.idle();
      const row = s.store.get(GRANT, id)!;
      assert.equal(row.last_outcome, null);
      assert.equal(row.fails, 0);
      assert.equal(s.engine.nextDue(), null, "no retry queued");
    });
  }
});

test("stopAll(true) aborts and forgets everything; the alarm delivers what lost its timer", async (t) => {
  const s = setup(t);
  s.subscribe(1);
  s.pin();
  const due = s.engine.nextDue();
  assert.equal(due, START + EVENTS_SETTLE_MS);
  // The object was evicted: its timers are gone, the row stays, and the alarm rings.
  s.engine.stopAll();
  t.mock.timers.tick(EVENTS_SETTLE_MS);
  await s.engine.idle();
  assert.equal(s.received.length, 0);
  s.engine.deliverDue();
  await s.engine.idle();
  assert.equal(s.received.length, 1);
  assert.equal(s.engine.nextDue(), null);
  s.pin();
  s.engine.stopAll(true);
  assert.deepEqual(s.store.list(GRANT), []);
  assert.equal(s.engine.nextDue(), null);
});

test("a call in flight defers the notice, for at most 60 s after the pin, and no later", async (t) => {
  const s = setup(t);
  s.subscribe(1);
  s.state.deferred = true;
  const pinnedAt = Date.now();
  s.pin();
  await s.advance(EVENTS_DEFER_MAX_MS - 1);
  assert.equal(s.received.length, 0);
  await s.advance(1);
  assert.equal(s.received.length, 1, "goes at +60 s, once the cap is reached");
  assert.equal(s.received[0]!.time, pinnedAt + EVENTS_DEFER_MAX_MS);
});

test("local budgets: events:<grant> and the shared events: scope, 200 a day, counted before the POST; Grok's are untouched", async (t) => {
  const s = setup(t);
  s.subscribe(1);
  const day = new Date(START).toISOString().slice(0, 10);
  s.store.setBudget(`events:${GRANT}`, { day, count: EVENTS_DAY_MAX - 1 });
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  assert.equal(s.received.length, 1);
  assert.deepEqual(s.store.budget(`events:${GRANT}`), { day, count: EVENTS_DAY_MAX });
  assert.deepEqual(s.store.budget("events:sandbox"), { day, count: 1 });
  s.pin();
  await s.advance(EVENTS_GAP_MS);
  assert.equal(s.received.length, 1, "the 201st is not sent");
  assert.equal(s.slots.length, 1, "and takes no global slot");

  // The shared scope bounds every grant together.
  s.store.setBudget(`events:${GRANT}`, { day, count: 0 });
  s.store.setBudget("events:sandbox", { day, count: EVENTS_DAY_MAX });
  s.pin();
  await s.advance(EVENTS_GAP_MS);
  assert.equal(s.received.length, 1);

  // A refused global slot sends nothing and spends nothing locally.
  s.store.setBudget("events:sandbox", { day, count: 0 });
  s.state.slot = false;
  s.pin();
  await s.advance(EVENTS_GAP_MS);
  assert.equal(s.received.length, 1);
  assert.deepEqual(s.store.budget("events:sandbox"), { day, count: 0 });
  assert.ok(s.slots.every((scope) => scope === "events"), "only the events scope, never Grok's");
  assert.equal(s.inflight.deliveries.size, 0, "a POST that never went leaves nothing in flight");

  // Grok's budget keys and counters were never read or written.
  const wakeKeys = s.kv.list("wake");
  assert.deepEqual(wakeKeys, []);
  assert.equal(kvWakeStore(s.kv).budget(GRANT), null);
  assert.throws(() => new EventsEngine(s.store, { } as EventsHost, { shapes, sharedScope: "sandbox" }), /events:/);
  assert.throws(() => new EventsEngine(s.store, { } as EventsHost, { shapes: [], sharedScope: "events:sandbox" }), /shapes/);
});

test("view shows the host only, never the URL path or the secret, and leaves out lapsed and rotated rows", async (t) => {
  const s = setup(t);
  const id = s.subscribe(1);
  s.subscribe(2, { grant_secret_hash: "c".repeat(64) });
  s.subscribe(3, { refresh_before: Date.now() });
  const view = s.engine.view(GRANT);
  assert.deepEqual(view, [{ id, host: HOST, status: "active", created_at: new Date(START + 1).toISOString(), last_at: null, last_outcome: null }]);
  const text = JSON.stringify(view);
  assert.ok(!text.includes(PREFIX) && !text.includes(whsec(1)) && !text.includes("secret"));
  assert.equal(s.engine.hasSubscriptions(GRANT), true);
  s.state.hash = "d".repeat(64);
  assert.deepEqual(s.engine.view(GRANT), []);
  assert.equal(s.engine.hasSubscriptions(GRANT), false);
});

// ---- fix round 1 (PR #267 reviews) ----

/** Run the microtasks and immediates a tick started, without moving the mocked clock. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a retry held on its slot is never sent once a newer pin replaced it (D7)", async (t) => {
  const s = setup(t);
  s.subscribe(1);
  let first = true;
  s.receiver.status = () => {
    const status = first ? 503 : 200;
    first = false;
    return new Response(null, { status });
  };
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  assert.equal(s.received.length, 1);
  const old = s.received[0]!.eventId;
  const held = barrier();
  const release = barrier();
  s.state.slot = () => {
    held.open();
    return release.reached.then(() => true);
  };
  t.mock.timers.tick(EVENTS_RETRY_MS);
  await held.reached;
  s.pin();
  s.state.slot = true;
  release.open();
  await s.engine.idle();
  assert.equal(s.received.length, 1, "the replaced retry is not sent");
  await s.advance(EVENTS_GAP_MS);
  assert.equal(s.received.length, 2);
  assert.notEqual(s.received[1]!.eventId, old);
  assert.equal(s.received.filter((r) => r.eventId === old).length, 1, "the old eventId went out once only");
});

test("stopAll, stopAll(true) and purge end a fan-out whose first POST waits on its slot: no sibling asks or sends", async (t) => {
  for (const stop of ["stopAll", "stopAll(true)", "purge"] as const) {
    await t.test(stop, async (t) => {
      const s = setup(t);
      s.subscribe(1);
      const second = s.subscribe(2);
      const held = barrier();
      const release = barrier();
      s.state.slot = () => {
        held.open();
        return release.reached.then(() => true);
      };
      s.pin();
      t.mock.timers.tick(EVENTS_SETTLE_MS);
      await held.reached;
      if (stop === "stopAll") s.engine.stopAll();
      else if (stop === "stopAll(true)") s.engine.stopAll(true);
      else s.engine.purge(GRANT);
      release.open();
      await s.engine.idle();
      assert.equal(s.slots.length, 1, "the second subscription never asks for a slot");
      assert.equal(s.fetcher.mock.callCount(), 0);
      if (stop === "stopAll") assert.equal(s.store.get(GRANT, second)?.last_outcome, null, "and no outcome is written");
    });
  }
});

test("the 15 s gap runs from POSTs actually sent: a slow slot doesn't shorten it, a refused slot doesn't move it", async (t) => {
  const s = setup(t);
  s.subscribe(1);
  const SLOW = 8_000;
  s.state.slot = () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), SLOW));
  s.pin();
  t.mock.timers.tick(EVENTS_SETTLE_MS);
  await flush();
  t.mock.timers.tick(SLOW);
  await s.engine.idle();
  assert.equal(s.received.length, 1);
  const firstAt = s.received[0]!.time;
  assert.equal(firstAt, START + EVENTS_SETTLE_MS + SLOW);
  s.state.slot = true;
  s.pin();
  await s.advance(EVENTS_GAP_MS * 2);
  assert.equal(s.received.length, 2);
  assert.ok(s.received[1]!.time - firstAt >= EVENTS_GAP_MS, `${s.received[1]!.time - firstAt} ms apart`);

  // A refused slot sends nothing and leaves the clock where the last POST put it.
  await s.advance(EVENTS_GAP_MS);
  s.state.slot = false;
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  assert.equal(s.received.length, 2);
  s.state.slot = true;
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  assert.equal(s.received.length, 3, "the next notice is not pushed back by the refused one");
});

test("a receiver that always answers 503 is suspended after 5 failed POSTs although new pins keep replacing the retries", async (t) => {
  const s = setup(t);
  const id = s.subscribe(1);
  s.receiver.status = 503;
  for (let i = 0; i < 40 && s.store.get(GRANT, id)!.status === "active"; i++) {
    s.pin();
    await s.advance(4_000);
  }
  const row = s.store.get(GRANT, id)!;
  assert.equal(row.status, "suspended");
  assert.equal(row.fails, EVENTS_SUSPEND_AFTER);
  assert.equal(s.received.length, EVENTS_SUSPEND_AFTER, "suspended after exactly 5 failed POSTs");
  assert.equal(row.last_code, 503);
  s.pin();
  await s.advance(EVENTS_GAP_MS * 2);
  assert.equal(s.received.length, EVENTS_SUSPEND_AFTER);
});

test("a failed event counts once: its failed retry does not count it again, and a 2xx resets the count", async (t) => {
  const s = setup(t);
  const id = s.subscribe(1);
  s.receiver.status = 500;
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  await s.advance(EVENTS_RETRY_MS);
  assert.equal(s.received.length, 2);
  assert.equal(s.store.get(GRANT, id)!.fails, 1);
  s.receiver.status = 200;
  s.pin();
  await s.advance(EVENTS_GAP_MS);
  assert.equal(s.store.get(GRANT, id)!.fails, 0);
});

test("EventsEngine requires a shared events: budget scope", (t) => {
  const s = setup(t);
  for (const sharedScope of [undefined, "", "sandbox", "events:"]) {
    assert.throws(() => new EventsEngine(s.store, {} as EventsHost, { shapes, sharedScope } as unknown as EventsEngineOptions), /shared budget scope/, String(sharedScope));
  }
});

test("delivery passes and alarms sweep lapsed rows and the grant's rows of a rotated secret, with their secret bytes", async (t) => {
  const s = setup(t);
  s.subscribe(1);
  s.subscribe(2, { grant_secret_hash: "c".repeat(64) });
  s.subscribe(3, { refresh_before: Date.now() + 1_000 });
  const raw = () => s.kv.list("events_sub:").map(([key]) => key.split(":").at(-1));
  assert.equal(raw().length, 3);
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  assert.deepEqual(raw(), ["sub_0000000000000001"], "the delivery pass swept the rotated and the lapsed rows");
  s.store.upsert(GRANT, "sub_lapsing", { ...s.store.get(GRANT, "sub_0000000000000001")!, refresh_before: Date.now() + 1 });
  await s.advance(2);
  s.engine.deliverDue();
  await s.engine.idle();
  assert.deepEqual(raw(), ["sub_0000000000000001"], "the alarm swept the lapsed row");
});

test("a stale retry is dropped before it asks for a global slot", async (t) => {
  for (const change of ["removed", "resubscribed", "suspended"] as const) {
    await t.test(change, async (t) => {
      const s = setup(t);
      const id = s.subscribe(1);
      s.receiver.status = 503;
      s.pin();
      await s.advance(EVENTS_SETTLE_MS);
      assert.equal(s.slots.length, 1);
      const row = s.store.get(GRANT, id)!;
      if (change === "removed") s.store.remove(GRANT, id);
      else if (change === "resubscribed") s.store.upsert(GRANT, id, { ...row, gen: crypto.randomUUID() });
      else s.store.upsert(GRANT, id, { ...row, status: "suspended" });
      await s.advance(EVENTS_RETRY_MS);
      assert.equal(s.slots.length, 1, "no slot is spent on it");
      assert.equal(s.received.length, 1);
      assert.equal(s.engine.nextDue(), null);
    });
  }
});

test("the exported live-row helper never returns the signing bytes or the URL", async (t) => {
  const s = setup(t);
  const id = s.subscribe(1);
  s.subscribe(2, { grant_secret_hash: "c".repeat(64) });
  const rows = liveEventSubscriptions(s.store, GRANT, HASH, Date.now());
  assert.deepEqual(rows, [{ id, host: HOST, status: "active", created_at: new Date(START + 1).toISOString(), last_at: null, last_outcome: null }]);
  assert.deepEqual(Object.keys(rows[0]!), ["id", "host", "status", "created_at", "last_at", "last_outcome"]);
});

test("open callbacks (TIN-1369): a shape's POST asks for a known slot, any other public callback for an open one", async (t) => {
  const s = setup(t, { openCallbacks: { egress: "public-only", refuse: ["apc.tineira.com"] } });
  const known = s.subscribe(1);
  const open = s.subscribe(2, { url: "https://hooks.client.example.org/mcp/events/2" });
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  assert.deepEqual(s.received.map((r) => r.sub), [known, open]);
  assert.deepEqual(s.slots, ["events", "events"]);
  assert.deepEqual(s.knowns, [true, false]);
});

test("open callbacks: without them a stored open URL gets no slot and no POST", async (t) => {
  const s = setup(t);
  s.subscribe(2, { url: "https://hooks.client.example.org/mcp/events/2" });
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  assert.equal(s.received.length, 0);
  assert.deepEqual(s.slots, []);
});

test("open callbacks: a refused host, or a shape's host off its shape, gets no slot and no POST", async (t) => {
  const o = setup(t, { openCallbacks: { egress: "public-only", refuse: ["apc.tineira.com"] } });
  o.subscribe(3, { url: "https://dock.apc.tineira.com/hook" });
  o.subscribe(4, { url: `https://${HOST}/other/path` });
  o.pin();
  await o.advance(EVENTS_SETTLE_MS);
  assert.equal(o.received.length, 0);
  assert.deepEqual(o.slots, []);
});

test("open callbacks: the engine starts with no shapes only when they are on, and needs the refuse list", (t) => {
  const s = setup(t);
  assert.throws(() => new EventsEngine(s.store, {} as EventsHost, { shapes: [], sharedScope: "events:sandbox" }), /shapes or open callbacks/);
  assert.doesNotThrow(() => new EventsEngine(s.store, {} as EventsHost, { shapes: [], sharedScope: "events:sandbox", openCallbacks: { egress: "public-only", refuse: [] } }));
  assert.throws(() => new EventsEngine(s.store, {} as EventsHost, { shapes: [], sharedScope: "events:sandbox", openCallbacks: { egress: "public-only" } as EventsOpenCallbacks }), /refuse/);
  assert.throws(() => new EventsEngine(s.store, {} as EventsHost, { shapes: [], sharedScope: "events:sandbox", openCallbacks: { refuse: [] } as unknown as EventsOpenCallbacks }), /egress/);
});

test("open callbacks: the engine keeps its own copy of the configuration", async (t) => {
  const mutable = [...shapes];
  const s = setup(t, { shapes: mutable });
  const id = s.subscribe(1);
  mutable.length = 0;
  s.pin();
  await s.advance(EVENTS_SETTLE_MS);
  assert.deepEqual(s.received.map((r) => r.sub), [id]);
  assert.deepEqual(s.knowns, [true]);
});

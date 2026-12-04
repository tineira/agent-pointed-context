/**
 * Pulse's global budget (TIN-1083): the MCP Events scopes keep counters of their own, so an Events flood never
 * touches Grok's Wake on pin counter (`take()` with no scope, `wake_days`), and the reverse. Run on the real class over
 * Node's SQLite (durableObjectRoom), with the clock mocked.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { durableObjectRoom, installWorkersStandIn } from "@tineira/apc-conformance/workers";

installWorkersStandIn();
const { WakeBudget, WAKE_GLOBAL_DAY_MAX, EVENTS_GLOBAL_DAY_MAX, VERIFY_GLOBAL_DAY_MAX, VERIFY_HOST_MINUTE_MAX } =
  await import(new URL("../src/worker/wake-budget.ts", import.meta.url).href);

const HOST = "connectors.api.openai.com";

function budget(t: TestContext, now = "2026-12-03T12:00:10.000Z") {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const room = durableObjectRoom();
  t.after(() => room.db.close());
  const object = new WakeBudget(room.ctx, {});
  const grok = () => room.db.prepare("select day, count from wake_days order by day").all().map((r) => ({ ...r }));
  return { room, object, grok };
}

const takeMany = (n: number, take: () => boolean) => Array.from({ length: n }, take).filter(Boolean).length;

test("an Events flood leaves Grok's counter and its SQL untouched, and Grok's flood leaves Events alone", (t) => {
  const b = budget(t);
  assert.equal(takeMany(EVENTS_GLOBAL_DAY_MAX + 1, () => b.object.take("events")), EVENTS_GLOBAL_DAY_MAX);
  assert.deepEqual(b.grok(), [], "Grok's table was never written");
  assert.equal(takeMany(WAKE_GLOBAL_DAY_MAX + 1, () => b.object.take()), WAKE_GLOBAL_DAY_MAX, "Grok still has its whole day");
  assert.deepEqual(b.grok(), [{ day: "2026-12-03", count: WAKE_GLOBAL_DAY_MAX }]);
  assert.equal(b.object.take("verify", HOST), true, "verifications count apart from event POSTs");
  assert.deepEqual(b.room.db.prepare("select scope, day, count from events_days order by scope").all().map((r) => ({ ...r })), [
    { scope: "events", day: "2026-12-03", count: EVENTS_GLOBAL_DAY_MAX },
    { scope: "verify", day: "2026-12-03", count: 1 },
  ]);
  assert.deepEqual(b.grok(), [{ day: "2026-12-03", count: WAKE_GLOBAL_DAY_MAX }]);
});

test("Grok's take keeps ignoring a caller's timestamp, and an unknown scope is refused without a write", (t) => {
  const b = budget(t);
  assert.equal(Reflect.apply(b.object.take, b.object, [Date.parse("2026-12-04T00:00:00Z")]), true);
  assert.deepEqual(b.grok(), [{ day: "2026-12-03", count: 1 }]);
  for (const scope of ["grok", "wake", "", "EVENTS", null, true, false, {}, [], NaN, Infinity, -Infinity]) {
    assert.equal(Reflect.apply(b.object.take, b.object, [scope]), false, String(scope));
  }
  assert.equal(Reflect.apply(b.object.take, b.object, [0]), true, "a finite number is the old timestamp call");
  for (const host of [undefined, "", "Host.Example", "a b", "x".repeat(254), 42]) {
    assert.equal(Reflect.apply(b.object.take, b.object, ["verify", host]), false, String(host));
  }
  assert.deepEqual(b.grok(), [{ day: "2026-12-03", count: 2 }], "the refused arguments charged nothing");
  const events = b.room.db.prepare("select name from sqlite_master where name = 'events_days'").all();
  assert.ok(events.length === 0 || b.room.db.prepare("select count(*) as n from events_days").get()!.n === 0);
});

test("verifications: at most 10 a minute per destination host, 500 a day in all", (t) => {
  const b = budget(t);
  assert.equal(takeMany(VERIFY_HOST_MINUTE_MAX + 1, () => b.object.take("verify", HOST)), VERIFY_HOST_MINUTE_MAX);
  assert.equal(b.object.take("verify", "other.example"), true, "another host has its own minute");
  t.mock.timers.tick(60_000);
  assert.equal(b.object.take("verify", HOST), true, "the next minute");
  let granted = VERIFY_HOST_MINUTE_MAX + 2;
  for (let i = 0; granted < VERIFY_GLOBAL_DAY_MAX; i++) if (b.object.take("verify", `h${i}.example`)) granted++;
  assert.equal(b.object.take("verify", "fresh.example"), false, "the day's verifications are used up");
  assert.equal(b.object.take("events"), true, "event POSTs are a separate day");
  assert.equal(b.object.take(), true, "and Grok's too");
  assert.ok(b.room.db.prepare("select count(*) as n from events_verify_minutes").get()!.n as number <= VERIFY_GLOBAL_DAY_MAX);
});

test("the Events day resets at UTC midnight and drops old days", (t) => {
  const b = budget(t, "2026-12-03T23:59:59.999Z");
  assert.equal(takeMany(EVENTS_GLOBAL_DAY_MAX, () => b.object.take("events")), EVENTS_GLOBAL_DAY_MAX);
  assert.equal(b.object.take("events"), false);
  t.mock.timers.tick(1);
  assert.equal(b.object.take("events"), true);
  assert.deepEqual(b.room.db.prepare("select scope, day, count from events_days").all().map((r) => ({ ...r })), [{ scope: "events", day: "2026-12-04", count: 1 }]);
});

test("the Events path is a true private method, out of reach over RPC", (t) => {
  const b = budget(t);
  assert.equal("takeEvents" in b.object, false);
  assert.equal(Object.getOwnPropertyNames(WakeBudget.prototype).filter((name) => name !== "constructor").join(","), "take");
});

#!/usr/bin/env node
/** Exercise Pulse's real global WakeBudget Durable Object in workerd. */
import assert from "node:assert/strict";
import { startWorkerd } from "./lib/dock-workerd.mjs";

const runtime = await startWorkerd({ wakeBudget: true });
try {
  const midnight = Date.parse("2026-11-17T23:59:59.999Z");
  // An MCP Events flood first (TIN-1083): its own counters, so Grok's day below stays whole.
  assert.equal((await runtime.takeWakeSlots(0, 2_001, "events")).granted, 2_000, "Events POSTs have their own 2,000 a day");
  assert.equal((await runtime.takeWakeSlots(0, 11, "verify", "connectors.api.openai.com")).granted, 10, "10 verifications a minute per host");
  for (const args of [[null], [true], [{}], ["grok"], [{ kind: "verification", principal: "g", host: "connectors.api.openai.com" }]]) {
    assert.equal((await runtime.takeWakeSlots(0, 1, undefined, undefined, args)).granted, 0, `take(${JSON.stringify(args)}) is refused`);
  }
  assert.equal((await runtime.takeWakeSlots(0, 1, undefined, undefined, ["verify", "fresh.example"], "takeEvents")).granted, 0, "the Events path is not an RPC method");
  assert.equal((await runtime.takeWakeSlots(midnight, 2_001)).granted, 2_000, "Pulse's exported WakeBudget grants exactly 2,000 slots");
  assert.equal((await runtime.takeWakeSlots(midnight, 1)).granted, 0, "another RPC to the same global budget stays capped");
  assert.equal((await runtime.takeWakeSlots(midnight + 1, 1)).granted, 0, "caller timestamps cannot reset Pulse's global wake budget");
  console.log("Pulse WakeBudget in workerd: passed (11 checks)");
} finally {
  await runtime.stop();
}

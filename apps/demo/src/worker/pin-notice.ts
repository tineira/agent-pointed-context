/**
 * The pin notice through MCP Events in Pulse (TIN-1084, design v2 § 3–§ 6, experimental): the flag, the pinned callback
 * shapes, the sandbox's own verification limit and the sandbox-life rule. The protocol and the delivery are
 * `@tineira/apc-server/events`; this file holds only what Pulse decides.
 */
import type { ApcKv } from "@tineira/apc-server";
import type { EventsCallbackShape } from "@tineira/apc-server/events";

/**
 * Verifications one sandbox may start (Mythos P3-5, TIN-1367 item 2): the global per-host limit in `WakeBudget` (10 a
 * minute) is everyone's while ChatGPT is the one pinned host, so a sandbox takes from it only within these.
 */
export const EVENTS_VERIFY_SANDBOX_MINUTE_MAX = 3;
export const EVENTS_VERIFY_SANDBOX_DAY_MAX = 20;
/** The sandbox's verification counter in its apc_kv: outside the prefixes the Events store owns. */
const VERIFY_KEY = "pin_notice_verify";

/** The one placeholder a shape may end with: the callback's own id, 32 lowercase hex characters. */
const HEX32 = "{hex32}";

/**
 * `EVENTS_CALLBACK_SHAPES`: callback URL shapes separated by commas or spaces. Each is `https://<host><path prefix>{hex32}`,
 * for example `https://connectors.api.openai.com/webhook/mcp-events/{hex32}`: an exact DNS host (lowercase, no port, no
 * IP literal), a literal path prefix, and `{hex32}` for the rest of the path. Any entry that is not exactly that makes
 * the whole list empty (fail closed, diff check A2): a typo turns the pin notice off instead of widening it.
 */
export function parseCallbackShapes(raw: unknown): EventsCallbackShape[] {
  if (typeof raw !== "string") return [];
  const entries = raw.split(/[\s,]+/).filter(Boolean);
  const shapes: EventsCallbackShape[] = [];
  for (const entry of entries) {
    const m = /^https:\/\/([a-z0-9.-]{1,253})(\/[A-Za-z0-9._~\/-]*)\{hex32\}$/.exec(entry);
    if (!m || !entry.endsWith(HEX32)) return [];
    const [, hostname, pathPrefix] = m as unknown as [string, string, string];
    let parsed: URL;
    try {
      parsed = new URL(`https://${hostname}${pathPrefix}`);
    } catch {
      return [];
    }
    if (parsed.hostname !== hostname || parsed.pathname !== pathPrefix || !hostname.includes(".") || hostname.startsWith(".") || hostname.endsWith(".") || /^[\d.]+$/.test(hostname) || pathPrefix.includes("//") || pathPrefix.includes("/../") || pathPrefix.includes("/./")) return [];
    shapes.push({ hostname, pathPrefix, pathSuffix: /[0-9a-f]{32}/ });
  }
  return shapes;
}

/**
 * The pinned shapes when the pin notice is on, or none. On only with `EVENTS_PIN_NOTICE` exactly "1" and at least one
 * valid shape (M3, M13): absent, "0", any other value or an empty or malformed list is off.
 */
export function pinNoticeShapes(env: { EVENTS_PIN_NOTICE?: string; EVENTS_CALLBACK_SHAPES?: string }): EventsCallbackShape[] {
  return env.EVENTS_PIN_NOTICE === "1" ? parseCallbackShapes(env.EVENTS_CALLBACK_SHAPES) : [];
}

/**
 * Spend one of the sandbox's verifications (3 a minute, 20 a UTC day), synchronously, before the global slot is asked
 * for. False spends nothing.
 */
export function takeSandboxVerify(kv: ApcKv, now: number): boolean {
  const iso = new Date(now).toISOString();
  const minute = iso.slice(0, 16);
  const day = iso.slice(0, 10);
  let row: { minute?: unknown; minute_count?: unknown; day?: unknown; day_count?: unknown } = {};
  try {
    row = JSON.parse(kv.get(VERIFY_KEY) ?? "{}") ?? {};
  } catch {
    row = {};
  }
  const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : Infinity);
  const inMinute = row.minute === minute ? count(row.minute_count) : 0;
  const inDay = row.day === day ? count(row.day_count) : 0;
  if (inMinute >= EVENTS_VERIFY_SANDBOX_MINUTE_MAX || inDay >= EVENTS_VERIFY_SANDBOX_DAY_MAX) return false;
  kv.put(VERIFY_KEY, JSON.stringify({ minute, minute_count: inMinute + 1, day, day_count: inDay + 1 }));
  return true;
}

/** The JSON-RPC methods a POST body carries (one message or a batch). */
export function rpcMethods(body: unknown): string[] {
  return (Array.isArray(body) ? body : [body]).flatMap((m) => {
    const method = m !== null && typeof m === "object" ? (m as { method?: unknown }).method : undefined;
    return typeof method === "string" ? [method] : [];
  });
}

/**
 * Sandbox life (M9, D8): only a POST that carries a `tools/call` extends it. `initialize`, `tools/list`, `events/*`,
 * `server/discover`, `ping` and notifications never do, so a client that only refreshes its subscription (ChatGPT
 * initializes before each) does not keep a sandbox alive on its own.
 */
export function extendsSandboxLife(body: unknown): boolean {
  return rpcMethods(body).includes("tools/call");
}

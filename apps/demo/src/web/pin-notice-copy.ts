/**
 * The pin notice's copy on the Agents screen (TIN-1084, experimental), pure so a test reads it. A subscription is shown
 * by its callback's host only (M14); the product named is Pulse's own constant for a known host, never the client's
 * text, and a host Pulse does not know is "An agent".
 */
import type { PinNoticeSubscription } from "./api.ts";

/** The callback hosts Pulse knows by product (the shapes pinned in EVENTS_CALLBACK_SHAPES, D1). */
const PRODUCTS: Record<string, string> = { "connectors.api.openai.com": "ChatGPT" };

/** The product behind the subscriptions, when every one names the same known host. */
export function pinNoticeProduct(subs: readonly Pick<PinNoticeSubscription, "host">[]): string {
  const names = new Set(subs.map((s) => PRODUCTS[s.host] ?? "An agent"));
  return names.size === 1 ? [...names][0]! : "An agent";
}

/** The card's title: "Pin notice: ChatGPT is watching for your pins (N)". */
export function pinNoticeTitle(subs: readonly Pick<PinNoticeSubscription, "host">[]): string {
  return `Pin notice: ${pinNoticeProduct(subs)} is watching for your pins (${subs.length})`;
}

function time(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** One subscription's line: host, created, status, last delivery. */
export function pinNoticeLine(sub: PinNoticeSubscription): { host: string; created: string; status: string; last: string } {
  return {
    host: sub.host,
    created: `since ${time(sub.created_at)}`,
    status: sub.status === "active" ? "On" : "Paused: the last notices didn't go through. It starts again when the agent subscribes again.",
    last: sub.last_at === null ? "No notice sent yet" : sub.last_outcome === "delivered" ? `Last notice ${time(sub.last_at)}` : `Last notice didn't go through (${time(sub.last_at)})`,
  };
}

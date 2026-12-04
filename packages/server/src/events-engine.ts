/// <reference types="node" />

/**
 * @experimental MCP Events pin notices, the delivery engine (TIN-1083, design v2 § 3 and § 6). A sibling of
 * `WakeEngine` (M1): its own schedule row per grant (`events_wake:<grant>`), its own aborts and its own budgets. It
 * shares only constants with Wake on pin; `WakeEngine`, `WakeRow` and `WakeStore` are not touched (I7).
 *
 * A pin makes a notice due after the settle time, or when the gap since the last one has passed. When it is due the
 * notice goes to each live, verified, unexpired, `active` subscription of the grant, oldest first. Each POST takes the
 * host's global slot first; then, with no await in between, the row is read and checked (alive, `holds`, `gen`,
 * expiry, verification, status, the URL shape, live and covered), the local budgets are counted, the body is signed
 * and `fetch` is called (M7, I3, I5). An outcome is written only to the `gen` it was sent for. A network error, 429,
 * 425 or 5xx gets one retry at +10 s with the same `eventId` (M6); a new pin replaces a waiting retry.
 */
import {
  checkCallback, deliveryRequest, eventsScheduleDue, eventsSubscriptionSummary, EVENTS_VERIFIED_MS, isRedirect,
  liveEventSubscriptions, newPinEventId, pinEventData,
  type EventsCallbackShape, type EventsQueued, type EventsStore, type EventsSubscription, type EventsSubscriptionSummary,
  type EventsWakeRow, type PinEventKind,
} from "./events.ts";
import { WAKE_DEFER_MAX_MS, WAKE_DEFER_MS, WAKE_SETTLE_MS } from "./wake.ts";
import { WAKE_DAY_MAX, WAKE_GAP_MS } from "./wake-shared.ts";

/** After a pin, the notice waits this long: a call already under way may take the pin. */
export const EVENTS_SETTLE_MS = WAKE_SETTLE_MS;
/** At most one notice per grant in this window. */
export const EVENTS_GAP_MS = WAKE_GAP_MS;
/** While the agent calls or waits, the notice is put off this long, again and again... */
export const EVENTS_DEFER_MS = WAKE_DEFER_MS;
/** ...for at most this long after the pin. */
export const EVENTS_DEFER_MAX_MS = WAKE_DEFER_MAX_MS;
/** Event POSTs per local scope (`events:<grant>`, `events:<sandbox>`) per UTC day, retries included. */
export const EVENTS_DAY_MAX = WAKE_DAY_MAX;
/** The one retry (M6). */
export const EVENTS_RETRY_MS = 10_000;
/** An event POST's deadline, from before the global slot to the response's headers. */
export const EVENTS_SEND_DEADLINE_MS = 10_000;
/** Consecutive failed events before a subscription is `suspended`. */
export const EVENTS_SUSPEND_AFTER = 5;

/** The global budgets a host keeps apart from Grok's: event POSTs, and verifications (`registerApcEvents`' slot). */
export type EventsSlotScope = "events" | "verify";

/** What only the server knows. Every check is synchronous; only the global slot may need an RPC. */
export interface EventsHost {
  /** The server still holds the grant (it exists, is not revoked, the sandbox or dock has not expired). */
  alive(grant: string): boolean;
  /** The grant still holds the secret whose SHA-256 hex this is (M2): a rotation ends the old subscriptions. */
  holds(grant: string, secretHash: string): boolean;
  /** The pin's source is still live. */
  live(grant: string, source: string, kind: PinEventKind): boolean;
  /** Nothing to tell: the agent was handed a pin of that source after `pendingAt`, or there is no current pin from it. */
  covered(grant: string, source: string, pendingAt: number, kind: PinEventKind): boolean;
  /** A call or a wait of the agent is in flight: it will hear of the pin itself. */
  deferred(grant: string): boolean;
  /** The global slot for one event POST, apart from Grok's counter. False or a throw prevents the POST. */
  takeSlot(scope: "events"): boolean | Promise<boolean>;
  /** Set the object's alarm again (it includes `nextDue()`). */
  arm(): Promise<void>;
  /** The page's state changed. */
  changed(): void;
  /** Work that runs on after the request that started it (waitUntil). */
  later?(work: Promise<unknown>): void;
}

export interface EventsEngineOptions {
  /** The host's pinned callback shapes, as given to `registerApcEvents`. Checked again before every POST. */
  shapes: readonly EventsCallbackShape[];
  /** A local budget every grant also counts in, such as `events:<sandbox>`. It must start with `events:`. */
  sharedScope?: string;
}

const emptySchedule = (): EventsWakeRow => ({ due: null, pending_at: null, pending_kind: null, pending_source: null, sent_at: null, queue: [] });
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Answer = "delivered" | "dropped" | "retry";

/** What a callback's answer means (M6): 2xx delivered; a network error, 429, 425 or 5xx one retry; anything else dropped. */
export function eventsOutcome(response: { status: number; type: string; redirected: boolean } | null): Answer {
  if (!response) return "retry";
  if (isRedirect(response)) return "dropped";
  if (response.status >= 200 && response.status < 300) return "delivered";
  if (response.status === 429 || response.status === 425 || (response.status >= 500 && response.status < 600)) return "retry";
  return "dropped";
}

/**
 * The Events state machine, one per Durable Object. Memory holds only timers; the POSTs in flight live in the
 * store's `inflight`, the Durable Object's own, so `purge`, `stopAll` and a store built elsewhere abort them alike.
 */
export class EventsEngine {
  private store: EventsStore;
  private readonly host: EventsHost;
  private readonly shapes: readonly EventsCallbackShape[];
  private readonly sharedScope: string | null;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Set<Promise<void>>();

  constructor(store: EventsStore, host: EventsHost, options: EventsEngineOptions) {
    if (options.shapes.length === 0) throw new Error("MCP Events requires pinned callback shapes");
    if (options.sharedScope !== undefined && !/^events:./.test(options.sharedScope)) throw new Error("An Events budget scope starts with events:");
    this.store = store;
    this.host = host;
    this.shapes = options.shapes;
    this.sharedScope = options.sharedScope ?? null;
  }

  /** The storage was wiped and made again: the same engine over the new store (with the same `inflight`). */
  useStore(store: EventsStore): void {
    if (store.inflight !== this.store.inflight) this.store.inflight.abortAll();
    this.store = store;
  }

  private later(work: Promise<unknown>): void {
    const running: Promise<void> = work.then(
      () => void this.running.delete(running),
      () => void this.running.delete(running),
    );
    this.running.add(running);
    this.host.later?.(running);
  }

  /** Resolves once the work started here has ended, including work it started meanwhile (tests). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }

  /** The grant's live subscriptions: unexpired and bound to the secret it holds now. */
  private subscriptions(grant: string, now: number): EventsSubscription[] {
    return liveEventSubscriptions(this.store, grant, (hash) => this.host.holds(grant, hash), now);
  }

  /** The ones a notice goes to: also `active` and verified in the last 24 h (I1). */
  private targets(grant: string, now: number): EventsSubscription[] {
    return this.subscriptions(grant, now).filter((sub) => sub.status === "active" && sub.verified_at + EVENTS_VERIFIED_MS > now);
  }

  /** Whether the grant holds subscriptions (M1: then no Grok webhook is set and no Wake on pin is offered). */
  hasSubscriptions(grant: string): boolean {
    return this.subscriptions(grant, Date.now()).length > 0;
  }

  /** What the owner's page shows (M14): the host only, never the URL's path or the secret. */
  view(grant: string): EventsSubscriptionSummary[] {
    return this.subscriptions(grant, Date.now()).flatMap((sub) => eventsSubscriptionSummary(sub) ?? []);
  }

  /** The earliest due time of any grant, or null: what the object's alarm includes. */
  nextDue(): number | null {
    let next: number | null = null;
    for (const { due } of this.store.pendingSchedules()) if (next === null || due < next) next = due;
    return next;
  }

  /**
   * A pin happened: if the grant has a subscription to tell, a notice is due EVENTS_SETTLE_MS from now, or when
   * EVENTS_GAP_MS since the last one has passed. A due already set stays; the newest pin is the one to cover. A new
   * pin replaces any waiting retry. Synchronous.
   */
  demand(grant: string, kind: PinEventKind, source: string): void {
    const now = Date.now();
    if (!this.host.alive(grant) || this.targets(grant, now).length === 0) return;
    const row = this.store.schedule(grant) ?? emptySchedule();
    const due = row.pending_at !== null && row.due !== null ? row.due : Math.max(now + EVENTS_SETTLE_MS, (row.sent_at ?? -Infinity) + EVENTS_GAP_MS);
    this.store.setSchedule(grant, { ...row, due, pending_at: now, pending_kind: kind, pending_source: source, queue: [] });
    this.schedule(grant);
  }

  /** A timer for the grant's earliest due, and the alarm as its backstop. */
  private schedule(grant: string): void {
    const old = this.timers.get(grant);
    if (old) clearTimeout(old);
    this.timers.delete(grant);
    const row = this.store.schedule(grant);
    const due = row ? eventsScheduleDue(row) : null;
    if (due === null) return;
    const timer = setTimeout(() => {
      if (this.timers.get(grant) === timer) this.timers.delete(grant);
      this.later(this.deliver(grant));
    }, Math.max(0, due - Date.now()));
    this.timers.set(grant, timer);
    this.later(this.host.arm());
  }

  private inFlight(grant: string, id?: string): boolean {
    const posts = this.store.inflight.deliveries.get(grant);
    return id === undefined ? (posts?.size ?? 0) > 0 : posts?.has(id) === true;
  }

  /**
   * What is due for the grant: the notice, which fans out to every target, and each waiting retry. Every decision
   * and the schedule's write happen before the first await; the POSTs then go one after another, each starting only
   * after the previous one called `fetch`.
   */
  async deliver(grant: string): Promise<void> {
    let row = this.store.schedule(grant);
    if (!row) return;
    const now = Date.now();
    if (!this.host.alive(grant)) {
      this.store.setSchedule(grant, { ...emptySchedule(), sent_at: row.sent_at });
      return this.schedule(grant);
    }
    const sends: EventsQueued[] = [];
    const deferred = (pendingAt: number) => this.host.deferred(grant) && now - pendingAt < EVENTS_DEFER_MAX_MS;
    let queue = row.queue;

    if (row.pending_at !== null && row.due !== null && row.due <= now) {
      const kind: PinEventKind = row.pending_kind === "page_reading" ? "page_reading" : "pin";
      const source = row.pending_source ?? "";
      const pendingAt = row.pending_at;
      if (!this.host.live(grant, source, kind) || this.host.covered(grant, source, pendingAt, kind)) {
        row = { ...row, due: null, pending_at: null, pending_kind: null, pending_source: null };
      } else if (this.inFlight(grant) || deferred(pendingAt)) {
        row = { ...row, due: now + EVENTS_DEFER_MS };
      } else {
        const event_id = newPinEventId();
        const at = new Date(pendingAt).toISOString();
        // The notice replaces whatever waited: at most one outstanding event per subscription.
        queue = [];
        for (const sub of this.targets(grant, now)) {
          sends.push({ id: sub.id, gen: sub.gen, event_id, kind, at, source, pending_at: pendingAt, due: now, attempt: 0 });
        }
        row = { ...row, due: null, pending_at: null, pending_kind: null, pending_source: null, sent_at: now };
      }
    }

    const kept: EventsQueued[] = [];
    for (const entry of queue) {
      if (entry.due > now) kept.push(entry);
      else if (!this.host.live(grant, entry.source, entry.kind) || this.host.covered(grant, entry.source, entry.pending_at, entry.kind)) continue;
      else if (this.inFlight(grant, entry.id) || deferred(entry.pending_at)) kept.push({ ...entry, due: now + EVENTS_DEFER_MS });
      else sends.push(entry);
    }
    this.store.setSchedule(grant, { ...row, queue: kept });
    this.schedule(grant);

    for (const entry of sends) {
      let launched!: () => void;
      const started = new Promise<void>((resolve) => { launched = resolve; });
      this.later(this.send(grant, entry, launched));
      await started;
    }
  }

  /**
   * The alarm: everything whose time came while no timer was left. Nothing is left due in the past afterwards, so
   * the alarm set from `nextDue()` never rings again at once.
   */
  deliverDue(): void {
    const now = Date.now();
    for (const { principal, due } of this.store.pendingSchedules()) if (due <= now) this.later(this.deliver(principal));
    // One whose host threw before it decided is dropped: a past due would make the alarm ring again at once, for ever.
    for (const { principal, due } of this.store.pendingSchedules()) {
      if (due > now) continue;
      const row = this.store.schedule(principal);
      if (row) this.store.setSchedule(principal, { ...emptySchedule(), sent_at: row.sent_at });
    }
  }

  /** One more POST in the local scopes today, if they allow it: counted before it is sent (I5). */
  private spend(grant: string, now: number, commit: boolean): boolean {
    const today = day(now);
    const scopes = [`events:${grant}`, ...(this.sharedScope ? [this.sharedScope] : [])];
    const counts = scopes.map((scope) => {
      const budget = this.store.budget(scope);
      return budget && budget.day === today ? budget.count : 0;
    });
    if (counts.some((count) => count >= EVENTS_DAY_MAX)) return false;
    if (commit) scopes.forEach((scope, i) => this.store.setBudget(scope, { day: today, count: counts[i]! + 1 }));
    return true;
  }

  /** Put an entry back for its subscription, replacing any other, unless a newer pin is pending. */
  private requeue(grant: string, entry: EventsQueued): void {
    const row = this.store.schedule(grant) ?? emptySchedule();
    if (row.pending_at !== null && row.pending_at > entry.pending_at) return;
    this.store.setSchedule(grant, { ...row, queue: [...row.queue.filter((e) => e.id !== entry.id), entry] });
    this.schedule(grant);
  }

  /** One POST to one subscription. `launched` is called once it either called `fetch` or gave up. */
  private async send(grant: string, entry: EventsQueued, launched: () => void): Promise<void> {
    const inflight = this.store.inflight;
    const cut = new AbortController();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), EVENTS_SEND_DEADLINE_MS);
    const posts = inflight.deliveries.get(grant) ?? new Map<string, AbortController>();
    posts.get(entry.id)?.abort();
    posts.set(entry.id, cut);
    inflight.deliveries.set(grant, posts);
    const release = () => {
      const current = inflight.deliveries.get(grant);
      if (current?.get(entry.id) === cut) {
        current.delete(entry.id);
        if (current.size === 0) inflight.deliveries.delete(grant);
      }
    };
    const signal = AbortSignal.any([cut.signal, deadline.signal]);
    let request: Promise<Response> | undefined;
    try {
      // The local budgets are checked first; the global slot is taken before the synchronous block.
      if (!this.spend(grant, Date.now(), false)) return;
      let allowed: boolean;
      let stopWaiting: (() => void) | undefined;
      try {
        const aborted = new Promise<never>((_resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          stopWaiting = () => signal.removeEventListener("abort", onAbort);
        });
        aborted.catch(() => {});
        allowed = (await Promise.race([this.host.takeSlot("events"), aborted])) === true;
      } catch {
        allowed = false;
      } finally {
        stopWaiting?.();
      }

      // ---- the synchronous block (M7, I3): no await from here to fetch ----
      const now = Date.now();
      if (!allowed || signal.aborted || !this.host.alive(grant)) return;
      const row = this.store.get(grant, entry.id);
      if (!row || row.gen !== entry.gen || !this.host.holds(grant, row.grant_secret_hash) || !(row.refresh_before > now) ||
          row.status !== "active" || !(row.verified_at + EVENTS_VERIFIED_MS > now)) return;
      const url = checkCallback(row.url, this.shapes);
      if (!url) return;
      if (!this.host.live(grant, entry.source, entry.kind) || this.host.covered(grant, entry.source, entry.pending_at, entry.kind)) return;
      if (this.host.deferred(grant) && now - entry.pending_at < EVENTS_DEFER_MAX_MS) {
        this.requeue(grant, { ...entry, due: now + EVENTS_DEFER_MS });
        return;
      }
      if (!this.spend(grant, now, true)) return;
      const init = deliveryRequest({ id: entry.id, secret_bytes: row.secret_bytes }, { eventId: entry.event_id, data: pinEventData(entry.kind, entry.at) }, Math.floor(now / 1000));
      request = fetch(url.href, { ...init, signal });
    } catch {
      // Never the URL or the secret in a log: the error may carry them.
      request = undefined;
    } finally {
      // Every early return lands here: nothing was sent, so nothing stays in flight.
      if (!request) {
        clearTimeout(timer);
        release();
      }
      launched();
    }
    if (!request) return;

    let answer: Answer;
    let code: number | null = null;
    try {
      const response = await request;
      void response.body?.cancel().catch(() => {});
      answer = eventsOutcome(response);
      code = response.status === 0 ? null : response.status;
    } catch {
      answer = "retry";
    } finally {
      clearTimeout(timer);
      release();
    }
    // Purged, stopped or replaced while in flight: nothing is written.
    if (cut.signal.aborted) return;
    const row = this.store.get(grant, entry.id);
    // An outcome lands only on the generation it was sent for: a late one for an old `gen` doesn't count.
    if (!row || row.gen !== entry.gen) return;
    if (answer === "retry" && entry.attempt === 0) {
      if (!this.host.alive(grant)) return;
      this.requeue(grant, { ...entry, attempt: 1, due: Date.now() + EVENTS_RETRY_MS });
      return;
    }
    const failed = answer !== "delivered";
    const fails = failed ? row.fails + 1 : 0;
    this.store.upsert(grant, entry.id, {
      ...row, last_at: Date.now(), last_outcome: failed ? "dropped" : "delivered", last_code: code, fails,
      status: fails >= EVENTS_SUSPEND_AFTER ? "suspended" : row.status,
    });
    this.host.changed();
  }

  /** The grant ended: its schedule, its subscriptions and its POSTs in flight go, synchronously. */
  purge(grant: string): void {
    const timer = this.timers.get(grant);
    if (timer) clearTimeout(timer);
    this.timers.delete(grant);
    this.store.purge(grant);
  }

  /** Stop everything in flight and every timer; with `forget`, every subscription and schedule goes too (expiry). */
  stopAll(forget = false): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.store.inflight.abortAll();
    if (forget) this.store.removeAll();
  }
}

/**
 * One visitor's sandbox: a Durable Object that holds its grants, view, pins and
 * event log, serves its MCP endpoint and its presence WebSocket. The data is the
 * demo's one world (demo-world.ts, TIN-621), the same for everyone and read-only;
 * the rest is the visitor's alone: a URL leads to exactly one sandbox.
 */
import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { APC_LINK_TOOL, PAIRING_CODE_TTL_MS, waitOpenLimitMs, type ApcProfile, type FocusRow, type FocusTarget, type PresenceWaitEvent } from "@tineira/apc-protocol";
import { APC_INSTRUCTIONS, ApcLinks, attachApcLink, confirmWithHub, ringHub, ringKey, requestConnect, CONSENT_REQUIRED, DockConsent, directGrantGate, dockGrantGate, pairWithHub, parseDockDrop, InflightCalls, MemoryWaitSlots, attachAttention, attachThen, attentionFor, envelopeBytes, initializeOf, isUnread, linkClient, newDirectGrant, parseProfiles, presenceEvent, revokedResponse, revokedToolResult, secretHash, sqlKv, thenBytes, toolError, toolResult, kvWakeStore, WakeEngine, wakeAppPlace, wakeHint, wakeResultHint, wakeToolDescription, wakeToolShape, withKey, WAKE_TOOL_ANNOTATIONS, WAKE_TOOL_NAME, WAKE_TOOL_TITLE, type ToolResult, type WakeHost } from "@tineira/apc-server";
import { DEMO_SEED, REGIONS, type Dataset, type Region } from "../model/seed.ts";
import { demoDataset, demoMarket } from "../model/demo-world.ts";
import { compatSummary, type CompatRow, type LoggedEvent } from "./compat.ts";
import { anyPageOpen, attendance, loopHinted } from "./page.ts";
import { bodyTooLarge, DOCK_TIMES, dockStateNow, hubAllowlist, readMcpBody, hubCallOptions, pairableProfiles, publicOrigin, type DockAppEnv, type DockStored } from "./dock-app.ts";
import { checkPin, resolveFocus, sanitizeView, trimView, type ClientConflict, type Grant, type StoredView } from "./domain.ts";
import { pickClientIcon } from "./client-icon.ts";
import { cleanName } from "./names.ts";
import { tourStep, type TourStep } from "./tour.ts";
import { productOf, sameProduct } from "../model/products.ts";
import { sessionPoint } from "./sessions.ts";
import type { WakeBudget } from "./wake-budget.ts";
import { EventsEngine, EventsInflight, kvEventsStore, registerApcEvents, type EventsCallbackShape, type EventsHost, type EventsStore } from "@tineira/apc-server/events";
import { extendsSandboxLife, pinNoticeShapes, rpcMethods, takeSandboxVerify } from "./pin-notice.ts";

export const SANDBOX_TTL_MS = 6 * 60 * 60_000;
/** The most Direct agents one sandbox holds, as in Signals (TIN-607). Dock-paired grants have their own cap in the hub. */
export const MAX_DIRECT_GRANTS = 20;
/** The view the landing hero shows (TIN-1070): its chart is Pulse's overview. The hero reports the same on a pin. */
const EMBED_VIEW = { screen: "overview", params: {}, selection: null } as const;
/** Wake on pin in Direct mode (TIN-973): Pulse's own routine and connector, never the dock's. */
export const PULSE_WAKE = wakeAppPlace("Pulse");
/** The budget every grant's wakes also count in: 200 a day per sandbox, so new grants give no fresh budget beyond it. */
const WAKE_SANDBOX_SCOPE = "sandbox";
/** A Direct grant's id (newDirectGrant): what the owner's wake routes take. */
const GRANT_ID = /^g_[0-9a-f]{1,32}$/;
/** An Events subscription's id (`sub_` + 16 hex, @tineira/apc-server/events): what the owner's Turn off takes. */
const SUBSCRIPTION_ID = /^sub_[0-9a-f]{16}$/;
/** A grant secret's SHA-256 hex, synchronously (the same value as `secretHash`): what the Events rows are bound to (M2). */
const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

/** Whether the code runs under `vite dev`, where alarms are not set (touch()). */
const dev = () => !!(import.meta as { env?: { DEV?: boolean } }).env?.DEV;

/**
 * The profiles Pulse serves (APC 0.5): the one source for its apc.json, its page (state.profiles) and its
 * own checks. What APC_PROFILES declares, with Dock only on the standard's deploy (APC_V2), where it pairs with a
 * dock's hub, and only while that pairing is configured (PUBLIC_ORIGIN and HUB_ORIGINS; M8, APC 0.10).
 */
export function servedProfiles(env: { APC_PROFILES?: string; APC_V2?: string } & DockAppEnv): ApcProfile[] {
  return pairableProfiles(parseProfiles(env.APC_PROFILES).filter((p) => p !== "dock" || env.APC_V2 === "1"), env);
}
const SERVER_VERSION = "0.2.0";
/** wait_for_focus ceiling on this host (TIN-95 measurement in DESIGN.md). WAIT_CEILING_S in .dev.vars overrides it for a local probe. */
export const WAIT_CEILING_S = 50;

export interface Env {
  SANDBOX: DurableObjectNamespace<Sandbox>;
  WAKE_BUDGET: DurableObjectNamespace<WakeBudget>;
  ASSETS: Fetcher;
  NEW_SANDBOX?: RateLimit;
  SANDBOX_CALLS?: RateLimit;
  /** Secret (wrangler secret put LOADTEST_KEY): a request carrying it in x-apc-loadtest skips the new-sandbox limit. */
  LOADTEST_KEY?: string;
  /** Local probes only (scripts/wait-ceiling.mjs): a higher wait_for_focus ceiling than WAIT_CEILING_S. */
  WAIT_CEILING_S?: string;
  /** Analytics Engine dataset of distinct agent sessions (sessions.ts). Written only when ANALYTICS_SALT is set too. */
  MCP_SESSIONS?: AnalyticsEngineDataset;
  /** Secret (wrangler secret put ANALYTICS_SALT): the HMAC key for session keys and IP hashes. */
  ANALYTICS_SALT?: string;
  /** "1" on Pulse's APC v2 deploy (TIN-382): agents from a dock's hub can pair. Never set on apc.tineira.com. */
  APC_V2?: string;
  /** Comma-separated origins of the agent docks (hubs) Pulse may pair with, under APC_V2: its allowlist (M1). */
  HUB_ORIGINS?: string;
  /** Pulse's public origin, as configured (M6, APC 0.10): what an owner request's Origin must equal, and where its MCP URLs live. */
  PUBLIC_ORIGIN?: string;
  /**
   * The profiles Pulse offers (APC 0.4, TIN-578), declared in one place: "direct,dock" in
   * wrangler.jsonc. Direct: the person makes agents here, each with its own MCP URL. Dock: agents
   * dropped from a dock's hub (with APC_V2). Missing or empty: both.
   */
  APC_PROFILES?: string;
  /**
   * The pin notice through MCP Events (TIN-1084, experimental): on only when exactly "1" and EVENTS_CALLBACK_SHAPES
   * holds at least one valid shape (pin-notice.ts). Off: no `events` capability, and `events/*` answers -32601.
   */
  EVENTS_PIN_NOTICE?: string;
  /** The pinned callback URL shapes, in the format pin-notice.ts parseCallbackShapes documents. Empty: off. */
  EVENTS_CALLBACK_SHAPES?: string;
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as object).sort().map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const bytes = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value ?? null)).length;
/** A dock grant waiting for the person to type the pairing code in their dock (APC 0.9): shown only on Pulse's own page. */
export interface DockPairing {
  code: string;
  expires_at: string;
}

/** A dock grant's link as stored: the hub and agent it is for, where it stands (APC 0.10) and the code it waits on. */
interface DockLink {
  [key: string]: SqlStorageValue;
  hub: string;
  agent: string;
  grant_id: string;
  /** in_flight, handoff or live; null on a link from before APC 0.10, which is live. */
  state: string | null;
  secret_hash: string | null;
  /** When the person allowed it, and when the hub acknowledged it: ms since the epoch. */
  allowed_at: number | null;
  acked_at: number | null;
  pairing_code: string | null;
  pairing_expires_at: string | null;
  /**
   * The binding (M10, APC 0.12): the hub's `pairing_id` from its acknowledgement (stored since TIN-389), and whether
   * that acknowledgement declared `binding: "pairing_id"` (1). Null `declared` (a link from before 0.12) is 0: the
   * stored id is then checked mismatch-only, as is the agent.
   */
  pairing_id: string | null;
  declared: number | null;
}

/** What a dock agent's drop answers the page (or Pulse for Windows). */
export interface PairHubAnswer {
  ok: boolean;
  error?: string;
  grant_id?: string;
  status?: string;
  /** consent_required: the nonce the Allow sends back, and the pairing code the consent shows (APC 0.9). */
  consent?: string;
  pairing_code?: string;
  /** True when the consent asks to replace an existing connection for this dock and agent. */
  replaces?: boolean;
  /** The grant waits for the dock owner's code: what the page's waiting card shows. */
  pairing?: DockPairing;
  /** The grant was made and handed to the hub, but the pin on the drop's target failed. */
  pin_error?: string;
}

export class Sandbox extends DurableObject<Env> {
  private sql: SqlStorage;
  /** apc_link (APC 0.4): which Direct and Dock grants are one agent. Its table is made again with the others (migrate). */
  private links!: ApcLinks;
  /** One wait_for_focus per grant (APC 0.8): every request of this sandbox runs in this object, so the places live in memory. */
  private readonly waitSlots = new MemoryWaitSlots();
  /** MCP's notifications/cancelled, which arrives in a POST of its own, reaches the call it names (APC 0.8). */
  private readonly calls = new InflightCalls();
  /** The open wait of each grant, from its wait events (APC 0.11): what a page that connects mid-wait is told first. */
  private readonly openWaits = new Map<string, PresenceWaitEvent>();
  /** Consent in the app, checked here (APC 0.7): the nonce the page shows its consent with. In the same table as the links. */
  private consent!: DockConsent;
  /** Dock drops being answered, by dock and agent (memory only): one at a time per agent. */
  private pairing = new Set<string>();
  /**
   * Wake on pin for the Direct grants of a Grok bot agent (TIN-973): the engine from @tineira/apc-server, one per
   * sandbox, over this sandbox's apc_kv. Made once (migrate gives it the new store after a wipe), so a POST in flight
   * can always be cut.
   */
  private wake!: WakeEngine;
  /** Tool calls in flight per grant, waits included (memory only): a pin during one reaches the agent without a wake. */
  private readonly callsInFlight = new Map<string, number>();
  /**
   * The pin notice through MCP Events (TIN-1084, experimental): what memory holds of it (a subscribe being verified per
   * grant, the POSTs in flight), one per object and shared by every Events store built here, so a purge aborts them.
   */
  private readonly eventsInflight = new EventsInflight();
  /** The Events engine, built next to the wake engine; null while the pin notice is off (flag or shapes). */
  private events: EventsEngine | null = null;
  /** The pinned callback shapes (empty: the pin notice is off). Read once: the deploy's vars do not change. */
  private readonly pinShapes: EventsCallbackShape[];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.pinShapes = pinNoticeShapes(env);
    // The page's heartbeat is answered by the runtime without waking the object: it never reaches the log or the presence channel.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
      await this.backfillSecretHashes();
    });
  }

  /** A dock link from before APC 0.10 has no secret hash: it gets one, so its hub can still give the grant back (M7). */
  private async backfillSecretHashes(): Promise<void> {
    const rows = this.sql.exec<{ grant_id: string; secret: string }>("select l.grant_id as grant_id, g.secret as secret from hub_links l join grants g on g.id = l.grant_id where l.secret_hash is null").toArray();
    for (const r of rows) this.sql.exec("update hub_links set secret_hash = ? where grant_id = ? and secret_hash is null", await secretHash(r.secret), r.grant_id);
  }

  private migrate(): void {
    this.sql.exec(`
      create table if not exists meta (key text primary key, value text not null);
      create table if not exists grants (
        id text primary key, secret text not null unique, label text not null, client_name text,
        regions text, created_at text not null, last_active_at text);
      create table if not exists view_state (id integer primary key check (id = 1), data text not null);
      create table if not exists agent_focus (
        grant_id text primary key references grants(id) on delete cascade,
        kind text not null, target_id text, part text, params text,
        pinned_at text not null, seen_at text,
        check (target_id is not null or params is not null),
        check (params is null or length(params) <= 1024));
      create table if not exists events (
        id integer primary key autoincrement, at text not null, type text not null, grant_id text, data text not null);
      create table if not exists hub_links (
        hub text not null, agent text not null, grant_id text not null references grants(id) on delete cascade,
        pairing_id text, created_at text not null, primary key (hub, agent));
      create table if not exists revoked_grants (
        secret_hash text primary key, grant_id text not null, hub text, agent text, revoked_at text not null);
      create table if not exists dock_consents (hub text not null, agent text not null, nonce text not null, primary key (hub, agent));
    `);
    // Columns added after the table: client_icon (TIN-350), the names (TIN-356). A sandbox made before lacks them.
    for (const column of ["client_icon", "client_title", "agent_name", "owner_name", "conflict", "client_ua"]) {
      try {
        this.sql.exec(`alter table grants add column ${column} text`);
      } catch {
        // already there
      }
    }
    // The pairing code a dock grant waits on (APC 0.9, TIN-859), until its hub connects or the grant goes.
    for (const column of ["pairing_code", "pairing_expires_at"]) {
      try {
        this.sql.exec(`alter table hub_links add column ${column} text`);
      } catch {
        // already there
      }
    }
    // A dock grant's lifecycle (APC 0.10, TIN-892): in_flight from the Allow, handoff from the hub's acknowledgement,
    // live from the hub's first committed initialize. A link from before has no state: its hub read it already (live).
    // The times are ms since the epoch; secret_hash is how a give-back and Cancel find the grant without its secret.
    // Whether the hub's acknowledgement declared the binding (APC 0.12, TIN-910); the value is pairing_id, kept since TIN-389.
    // Where and how to ring the hub after a pin (TIN-962, experimental): its ring address and the grant's ring key, from
    // the hub's answer to /apc/pair or /apc/confirm. Server side only.
    for (const column of ["state text", "secret_hash text", "allowed_at integer", "acked_at integer", "declared integer", "ring_url text", "ring_id text", "ring_key text"]) {
      try {
        this.sql.exec(`alter table hub_links add column ${column}`);
      } catch {
        // already there
      }
    }
    // A link from a Pulse before 0.10 that still waits for its code was never read by its hub: it is in handoff, not
    // live, and T_connect runs from now. (One without a code was connected by its hub's initialize: live.)
    this.sql.exec("update hub_links set state = 'handoff', acked_at = ? where state is null and pairing_code is not null", Date.now());
    // A grant made for a dock says so itself, in the statement that makes it: if its link is missing (a write that
    // failed between the two), it is never served as a Direct grant. It ends when it is next looked at (sweepDock).
    try {
      this.sql.exec("alter table grants add column dock integer");
    } catch {
      // already there
    }
    this.sql.exec("update grants set dock = 1 where dock is null and id in (select grant_id from hub_links)");
    // The landing hero's own grant (TIN-1070) says so itself, in the statement that makes it: one per sandbox, found
    // again by the hero on every open, so a lost answer or a reload never makes a second one.
    try {
      this.sql.exec("alter table grants add column embed integer");
    } catch {
      // already there
    }
    this.links = new ApcLinks(sqlKv(this.sql), { appName: "Pulse", grants: () => this.linkGrants() });
    this.consent = new DockConsent(sqlKv(this.sql));
    if (this.wake) this.wake.useStore(kvWakeStore(sqlKv(this.sql)));
    else this.wake = new WakeEngine(kvWakeStore(sqlKv(this.sql)), this.wakeHost(), { place: PULSE_WAKE, sharedScope: WAKE_SANDBOX_SCOPE });
    // The pin notice (TIN-1084): its engine next to the wake engine, over the same apc_kv and this object's one
    // EventsInflight. Off, no engine is made, and rows left from a time it was on go (the signing secrets with them).
    if (this.events) this.events.useStore(this.eventsStore());
    else if (this.pinShapes.length) this.events = new EventsEngine(this.eventsStore(), this.eventsHost(), { shapes: this.pinShapes, sharedScope: `events:${(this.ctx as { id?: { toString(): string } }).id?.toString() ?? "sandbox"}` });
    else this.eventsStore().removeAll();
    // A deploy without the Direct profile takes agents only from a dock (TIN-402): a grant with no
    // dock link is a leftover from before (the old default agent), and goes with its pins (TIN-410).
    // Not when APC_PROFILES is wrong and nothing is offered: a typo must not delete the person's agents.
    if (this.env.APC_V2 === "1" && servedProfiles(this.env).length > 0 && !this.offers("direct")) {
      for (const { id } of this.sql.exec<{ id: string }>("select id from grants where id not in (select grant_id from hub_links)").toArray()) {
        this.wake.purge(id);
        this.purgeEvents(id);
      }
      this.sql.exec("delete from agent_focus where grant_id in (select id from grants where id not in (select grant_id from hub_links))");
      this.sql.exec("delete from grants where id not in (select grant_id from hub_links)");
    }
  }

  // ---- storage helpers ----

  /** Whether Pulse offers this profile (APC_PROFILES). */
  private offers(profile: ApcProfile): boolean {
    return servedProfiles(this.env).includes(profile);
  }
  /** The path each live grant came by: Dock when a dock's hub holds it, Direct otherwise. */
  private linkGrants(): Array<{ id: string; path: ApcProfile }> {
    const dock = new Set(this.sql.exec<{ grant_id: string }>("select grant_id from hub_links").toArray().map((r) => r.grant_id));
    return this.sql.exec<{ id: string; dock: number | null }>("select id, dock from grants").toArray().map((r) => ({ id: r.id, path: dock.has(r.id) || r.dock === 1 ? "dock" : "direct" }));
  }

  /** A Direct grant (TIN-973): live, and by the path linkGrants gives it (not a dock's, not one whose link went missing). */
  private isDirect(grantId: string): boolean {
    return this.linkGrants().some((g) => g.id === grantId && g.path === "direct");
  }
  /**
   * Wake on pin is offered for a Direct grant whose client declares Grok bot (a hint, never authentication), and only
   * while the grant holds no Events subscription (M1, by state): then no webhook is set and no offer is made.
   */
  private wakeOffered(grantId: string): boolean {
    if (!this.isDirect(grantId) || this.eventsHeld(grantId)) return false;
    const g = this.sql.exec<{ client_name: string | null; client_ua: string | null }>("select client_name, client_ua from grants where id = ?", grantId).toArray()[0];
    return !!g && productOf(g.client_name, g.client_ua)?.id === "grok-bot";
  }
  /** Synchronous sandbox checks, plus the single global wake-budget RPC before a send. */
  private wakeHost(): WakeHost {
    return {
      // Not async alive(): that wipes. An expired sandbox wakes nobody.
      alive: () => !!this.meta("owner") && Number(this.meta("expires_at") ?? 0) > Date.now(),
      // A pin on this Direct grant, which still exists (a revoked or ended grant is gone) and is still Direct.
      live: (id, source) => source === id && this.isDirect(id),
      // Handed over strictly after the pin, or no pin left (unpinned): nothing to wake for.
      covered: (id, _source, pendingAt) => {
        const row = this.focusRow(id);
        return !row || (!!row.seen_at && Date.parse(row.seen_at) > pendingAt);
      },
      offered: (id) => this.wakeOffered(id),
      allowSend: () => this.env.WAKE_BUDGET.get(this.env.WAKE_BUDGET.idFromName("global")).take(),
      deferred: (id) => (this.callsInFlight.get(id) ?? 0) > 0,
      arm: () => this.arm(),
      changed: () => this.broadcast({ type: "grants" }),
      later: (work) => (this.ctx as { waitUntil?: (promise: Promise<unknown>) => void }).waitUntil?.(work),
    };
  }

  // ---- the pin notice through MCP Events (TIN-1084, experimental) ----

  /** The Events store over this sandbox's apc_kv and its one EventsInflight. Synchronous, like the wake store. */
  private eventsStore(): EventsStore {
    return kvEventsStore(sqlKv(this.sql), this.eventsInflight);
  }
  /** Whether the grant holds Events subscriptions (M1): then Wake on pin is neither set nor offered. */
  private eventsHeld(grantId: string): boolean {
    return this.events?.hasSubscriptions(grantId) ?? false;
  }
  /**
   * A grant ended (revoke, an ended dock grant, the start-up cleanup): its subscriptions and schedule go and what is in
   * flight for it is aborted, synchronously, next to `wake.purge`. With the pin notice off, rows left go the same way.
   */
  private purgeEvents(grantId: string): void {
    if (this.events) this.events.purge(grantId);
    else this.eventsStore().purge(grantId);
  }
  /** Synchronous sandbox checks for the Events engine, plus the global `events` slot in WakeBudget, apart from Grok's. */
  private eventsHost(): EventsHost {
    return {
      // An open, unexpired sandbox, and this grant still here and Direct (M10).
      alive: (id) => !!this.meta("owner") && Number(this.meta("expires_at") ?? 0) > Date.now() && this.isDirect(id),
      // The grant still holds the secret the subscription was made with (M2). Pulse never rotates a secret, but a
      // revoked grant whose id a later one took never matches.
      holds: (id, hash) => {
        const g = this.sql.exec<{ secret: string }>("select secret from grants where id = ?", id).toArray()[0];
        return !!g && sha256Hex(g.secret) === hash;
      },
      live: (id, source) => source === id && this.isDirect(id),
      covered: (id, _source, pendingAt) => {
        const row = this.focusRow(id);
        return !row || (!!row.seen_at && Date.parse(row.seen_at) > pendingAt);
      },
      deferred: (id) => (this.callsInFlight.get(id) ?? 0) > 0,
      takeSlot: (scope) => this.env.WAKE_BUDGET.get(this.env.WAKE_BUDGET.idFromName("global")).take(scope),
      arm: () => this.arm(),
      changed: () => this.broadcast({ type: "grants" }),
      later: (work) => (this.ctx as { waitUntil?: (promise: Promise<unknown>) => void }).waitUntil?.(work),
    };
  }
  /**
   * A verification's slot (design § 6): the sandbox's own limit first (3 a minute, 20 a day; Mythos P3-5), so one
   * sandbox can't use up the global per-host limit, then the global `verify` scope in WakeBudget. Fails closed.
   */
  private async takeVerifySlot(host: string): Promise<boolean> {
    if (!takeSandboxVerify(sqlKv(this.sql), Date.now())) return false;
    try {
      return (await this.env.WAKE_BUDGET.get(this.env.WAKE_BUDGET.idFromName("global")).take("verify", host)) === true;
    } catch {
      return false;
    }
  }

  private meta(key: string): string | null {
    const row = this.sql.exec<{ value: string }>("select value from meta where key = ?", key).toArray()[0];
    return row?.value ?? null;
  }
  private setMeta(key: string, value: string): void {
    this.sql.exec("insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value", key, value);
  }
  /** The demo's one world (TIN-621). A sandbox made before it kept a seed of its own; it is ignored. */
  private data(): Dataset {
    return demoDataset();
  }
  private grants(): Grant[] {
    return this.sql
      .exec<Record<string, string | null>>("select * from grants order by created_at")
      .toArray()
      .map((r) => ({
        id: r.id!,
        secret: r.secret!,
        label: r.label!,
        client_name: r.client_name ?? null,
        client_icon: r.client_icon ?? null,
        client_ua: r.client_ua ?? null,
        client_title: r.client_title ?? null,
        agent_name: r.agent_name ?? null,
        owner_name: r.owner_name ?? null,
        conflict: r.conflict ? (JSON.parse(r.conflict) as ClientConflict) : null,
        regions: r.regions ? (JSON.parse(r.regions) as Region[]) : null,
        created_at: r.created_at!,
        last_active_at: r.last_active_at ?? null,
      }));
  }
  private focusRow(grantId: string): FocusRow | null {
    const r = this.sql.exec<Record<string, string | null>>("select * from agent_focus where grant_id = ?", grantId).toArray()[0];
    if (!r) return null;
    return {
      grant_id: r.grant_id!,
      kind: r.kind!,
      id: r.target_id ?? null,
      part: r.part ?? null,
      params: r.params ? JSON.parse(r.params) : null,
      pinned_at: r.pinned_at!,
      seen_at: r.seen_at ?? null,
    };
  }
  private storedView(): StoredView | null {
    if (this.meta("share_view") === "0") return null;
    const r = this.sql.exec<{ data: string }>("select data from view_state where id = 1").toArray()[0];
    return r ? (JSON.parse(r.data) as StoredView) : null;
  }
  /**
   * One Analytics Engine point per initialize of a Direct grant (TIN-347, TIN-1039), with the source "pulse". An agent
   * that came through a dock is counted by the hub (source "dock"), so Pulse does not count its Dock grants again.
   * A failure here never fails the call.
   */
  private async countSession(request: Request, sid: string, grant: Grant, name: unknown, version: unknown, protocol: unknown, userAgent: string): Promise<void> {
    const { MCP_SESSIONS, ANALYTICS_SALT } = this.env;
    if (!MCP_SESSIONS || !ANALYTICS_SALT) return;
    try {
      MCP_SESSIONS.writeDataPoint(
        await sessionPoint(ANALYTICS_SALT, {
          source: "pulse",
          sid,
          grantId: grant.id,
          label: grant.label,
          clientName: typeof name === "string" ? name.slice(0, 100) : null,
          clientVersion: typeof version === "string" ? version.slice(0, 40) : null,
          protocolVersion: typeof protocol === "string" ? protocol.slice(0, 20) : null,
          userAgent,
          ip: request.headers.get("cf-connecting-ip"),
        }),
      );
    } catch {
      // analytics only
    }
  }
  private log(type: string, grantId: string | null, data: Record<string, unknown>): void {
    this.sql.exec("insert into events (at, type, grant_id, data) values (?, ?, ?, ?)", new Date().toISOString(), type, grantId, JSON.stringify(data));
  }
  /**
   * Extend the sandbox's life. Expiry is checked on every access (alive()),
   * so it holds with or without alarms; the alarm only deletes an idle
   * sandbox proactively. It is skipped under `vite dev` because the local
   * runtime on Windows drops the request of a Durable Object that sets one.
   */
  private async touch(): Promise<void> {
    this.setMeta("expires_at", String(Date.now() + SANDBOX_TTL_MS));
    await this.arm();
  }
  /**
   * The sandbox's one alarm (TIN-973): its expiry, or a pending wake on pin before it (the wake's backstop when the object
   * was evicted before its timer). Not under `vite dev` (see touch), nor before the sandbox is opened.
   */
  private async arm(): Promise<void> {
    if (dev() || !this.meta("owner")) return;
    const expiresAt = Number(this.meta("expires_at") ?? 0);
    await this.ctx.storage.setAlarm(Math.min(expiresAt, this.wake.nextDue() ?? Infinity, this.events?.nextDue() ?? Infinity));
  }

  /** An initialized sandbox that has not expired. An expired one is deleted on the spot. */
  private async alive(): Promise<boolean> {
    if (!this.meta("owner")) return false;
    if (Number(this.meta("expires_at") ?? 0) > Date.now()) return true;
    await this.expire();
    return false;
  }
  /** A page of the person's is open: one of its WebSockets is open and answered a heartbeat lately (page.ts). */
  private pageOpen(): boolean {
    const sockets = this.ctx.getWebSockets().map((ws) => ({
      open: ws.readyState === WebSocket.OPEN,
      lastPongAt: this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null,
      acceptedAt: Number((ws.deserializeAttachment() as { accepted_at?: number } | null)?.accepted_at ?? 0),
    }));
    return anyPageOpen(sockets, Date.now());
  }
  /** pageOpen as the agents may learn it: null while the person does not share their view (page.ts). */
  private attendance(): boolean | null {
    return attendance(this.meta("share_view") !== "0", () => this.pageOpen());
  }
  /** A wait of a grant opened or closed (APC 0.11): kept for pages that connect later, and published on the presence channel. */
  private noteWait(event: PresenceWaitEvent): void {
    if (event.state === "open") this.openWaits.set(event.grant_id, event);
    else this.openWaits.delete(event.grant_id);
    this.broadcast({ type: "presence", event });
  }
  /**
   * The waits open now, as the presence messages a page that just connected is sent, so it shows an agent already
   * listening. One older than the ceiling plus the margin is left out: a worker that died mid-wait sent no closed.
   */
  waitsNow(now: number = Date.now()): Array<{ type: "presence"; event: PresenceWaitEvent }> {
    const limit = waitOpenLimitMs(this.waitCeilingS());
    return [...this.openWaits.values()].filter((e) => now - Date.parse(e.at) < limit).map((event) => ({ type: "presence" as const, event }));
  }
  private waitCeilingS(): number {
    return Number(this.env.WAIT_CEILING_S) || WAIT_CEILING_S;
  }
  private broadcast(message: Record<string, unknown>): void {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // a closed socket is dropped by the runtime
      }
    }
  }

  /** Start over (TIN-411, v2 deploy only): delete everything, as when the sandbox expires. */
  async reset(): Promise<boolean> {
    if (this.env.APC_V2 !== "1") return false;
    await this.expire();
    return true;
  }

  /**
   * The alarm rings at the sandbox's end, or earlier for a wake on pin (TIN-973). Only an expired sandbox is deleted;
   * otherwise the due wakes go and the alarm is set again (for the next wake or the expiry). It never extends the
   * sandbox's life.
   */
  async alarm(): Promise<void> {
    if (Number(this.meta("expires_at") ?? 0) <= Date.now()) return this.expire();
    try {
      this.wake.deliverDue();
      // The pin notices due, and their one retry (TIN-1084), from the same alarm.
      this.events?.deliverDue();
      // The sends it started finish within this alarm (10 s for the slot RPC and POST together), so their outcome is written.
      await Promise.all([this.wake.idle(), this.events?.idle()]);
    } finally {
      await this.arm();
    }
  }

  /** Delete everything, as at the end of the sandbox's life: no wake goes meanwhile, and nothing in memory outlives it. */
  private async expire(): Promise<void> {
    this.wake.beginReset();
    try {
      this.wake.stopAll(true);
      this.wake.resetMemory();
      // The pin notice (TIN-1084): every subscription, schedule, verification and POST in flight goes, before any await.
      this.eventsInflight.abortAll();
      this.events?.stopAll(true);
      this.callsInFlight.clear();
      for (const ws of this.ctx.getWebSockets()) ws.close(1001, "sandbox expired");
      await this.ctx.storage.deleteAll();
      this.migrate();
    } finally {
      this.wake.endReset();
    }
  }

  // ---- owner RPC (the worker checked the owner secret first) ----

  async init(): Promise<{ owner: string }> {
    const existing = this.meta("owner");
    if (existing) return { owner: existing };
    const owner = randomHex(16);
    this.setMeta("owner", owner);
    this.setMeta("created_at", new Date().toISOString());
    this.setMeta("share_view", "1");
    this.setMeta("show_activity", "1");
    // Only the direct-only setup starts with an agent of its own; on the standard's deploy the person
    // makes one on the Agents screen, or drops one from a dock, when they want.
    if (this.env.APC_V2 !== "1" && this.offers("direct")) {
      const g = newDirectGrant();
      this.sql.exec("insert into grants (id, secret, label, regions, created_at) values (?, ?, ?, null, ?)", g.id, g.secret, "Your agent", g.created_at);
    }
    await this.touch();
    return { owner };
  }

  async isOwner(secret: string): Promise<boolean> {
    if (!(await this.alive())) return false;
    if (this.meta("owner") !== secret) return false;
    await this.touch();
    return true;
  }

  async dataset(): Promise<Dataset> {
    return this.data();
  }

  async state() {
    // A dock grant past its time has ended (APC 0.10): the page never lists it.
    this.sweepDock();
    const dock = new Map(this.dockRows().map((l) => [l.grant_id, l]));
    return {
      // The demo world's seed, always DEMO_SEED (TIN-621). Nothing new reads it: Pulse for Windows builds from before
      // read the state into a record with `seed` as a constructor parameter, so it stays in the answer for them.
      seed: DEMO_SEED,
      settings: { share_view: this.meta("share_view") !== "0", show_activity: this.meta("show_activity") !== "0" },
      // A dock grant's secret is its hub's alone (I4, APC 0.10): the page gets it only for a Direct agent, whose MCP URL it shows.
      // Wake on pin (TIN-973): offered for a Grok bot Direct grant; of a webhook, never the key, and of the URL only its end.
      // The pin notice (TIN-1084): a Direct grant's live subscriptions, each by its callback's host only (M14).
      grants: this.grants().map((g) => ({ ...g, secret: dock.has(g.id) ? "" : g.secret, pin: this.focusRow(g.id), wake_offer: this.wakeOffered(g.id), wake: this.isDirect(g.id) ? this.wake.view(g.id) : null, events: this.events && this.isDirect(g.id) ? this.events.view(g.id) : null })),
      tour: this.tour(),
      // APC v2 (TIN-382): on Pulse's v2 deploy, which dock agents are which grants.
      v2: this.env.APC_V2 === "1",
      // The profiles Pulse offers (APC 0.4), and which Direct and Dock grants are one agent: [direct, dock].
      profiles: servedProfiles(this.env),
      links: this.links.links(),
      // The docks Pulse pairs with, by host, for the page to name (TIN-402).
      hubs: this.env.APC_V2 === "1" ? hubAllowlist(this.env).hubs.map((h) => new URL(h).host) : [],
      // A dock grant still waiting for the code in the dock (APC 0.9) carries it, for this page only: never over MCP or to
      // the hub. `state` is where the grant stands (APC 0.10): in_flight (the Allow is being answered), handoff (the dock
      // has it and has not connected: with `pairing` the code is still to be typed, without it the dock said it is
      // connecting), live.
      hub_links: [...dock.values()].map((l) => ({
        hub: l.hub,
        agent: l.agent,
        grant_id: l.grant_id,
        state: (l.state ?? "live") as DockStored,
        pairing: l.state === "handoff" && l.pairing_code && l.pairing_expires_at ? { code: l.pairing_code, expires_at: l.pairing_expires_at } : null,
      })),
      expires_at: new Date(Number(this.meta("expires_at") ?? Date.now())).toISOString(),
    };
  }

  /** The guided first run (tour.ts): it follows the first agent that connected. */
  private tour(): { step: TourStep; grant_id: string | null } {
    const grantId = this.meta("tour_grant") ?? this.grants().find((g) => g.client_name)?.id ?? null;
    const reads = grantId
      ? new Set(
          this.sql
            .exec<{ data: string }>("select data from events where type = 'seen' and grant_id = ?", grantId)
            .toArray()
            .map((e) => (JSON.parse(e.data) as { pinned_at?: string }).pinned_at),
        ).size
      : 0;
    const step = tourStep({
      skipped: this.meta("tour_skip") === "1",
      done: this.meta("tour_done") === "1",
      acked: this.meta("tour_ack") === "1",
      grantId,
      hasPin: !!grantId && !!this.focusRow(grantId),
      reads,
    });
    return { step, grant_id: grantId };
  }

  async tourAction(action: unknown): Promise<{ ok: boolean }> {
    const key = action === "ack" ? "tour_ack" : action === "skip" ? "tour_skip" : action === "done" ? "tour_done" : null;
    if (!key) return { ok: false };
    this.setMeta(key, "1");
    this.broadcast({ type: "grants" });
    return { ok: true };
  }

  async reportView(raw: unknown): Promise<{ ok: boolean }> {
    return { ok: this.storeView(raw) };
  }

  /** What the page shows, kept for get_current_view while the person shares it. Synchronous storage work. */
  private storeView(raw: unknown): boolean {
    if (this.meta("share_view") === "0") return false;
    const view = sanitizeView(raw, this.data());
    if (!view) return false;
    this.sql.exec("insert into view_state (id, data) values (1, ?) on conflict(id) do update set data = excluded.data", JSON.stringify(view));
    return true;
  }

  async setSetting(name: "share_view" | "show_activity", on: boolean): Promise<void> {
    this.setMeta(name, on ? "1" : "0");
    if (name === "share_view" && !on) this.sql.exec("delete from view_state");
  }

  async pin(grantId: string, raw: unknown): Promise<{ ok: boolean; error?: string; pin?: FocusRow }> {
    const grant = this.grants().find((g) => g.id === grantId);
    if (!grant) return { ok: false, error: "unknown_grant" };
    const checked = checkPin(raw, grant, this.data());
    if ("error" in checked) return { ok: false, error: checked.error };
    const t: FocusTarget = checked.target;
    const pinnedAt = new Date().toISOString();
    this.sql.exec("delete from agent_focus where grant_id = ?", grantId);
    this.sql.exec(
      "insert into agent_focus (grant_id, kind, target_id, part, params, pinned_at, seen_at) values (?, ?, ?, ?, ?, ?, null)",
      grantId, t.kind, t.id, t.part, t.params ? JSON.stringify(t.params) : null, pinnedAt,
    );
    this.log("pin", grantId, { kind: t.kind, id: t.id, part: t.part, params: t.params, pinned_at: pinnedAt });
    const pin = this.focusRow(grantId)!;
    this.broadcast({ type: "pin", grant_id: grantId, pin });
    this.ringDock(grantId);
    // Wake on pin (TIN-973): a pin on a Direct grant is Pulse's to wake for, linked or not; a dock grant's is the dock's (the ring).
    // The pin notice (TIN-1084) the same way, for a grant with Events subscriptions: one kind per grant, so at most one acts.
    if (this.isDirect(grantId)) {
      this.wake.demand(grantId, "pin", grantId);
      this.events?.demand(grantId, "pin", grantId);
    }
    return { ok: true, pin };
  }

  /**
   * The doorbell (TIN-962, experimental): a pin on a dock grant tells its hub "a pin happened", with no target, so an
   * agent that is not calling can be woken. In the background; a failure only means the agent hears of it when it calls.
   */
  private ringDock(grantId: string): void {
    const r = this.sql.exec<{ ring_url: string | null; ring_id: string | null; ring_key: string | null }>("select ring_url, ring_id, ring_key from hub_links where grant_id = ?", grantId).toArray()[0];
    if (!r?.ring_url || !r.ring_id || !r.ring_key) return;
    const ringing = ringHub({ url: r.ring_url, id: r.ring_id }, r.ring_key, hubCallOptions(this.env));
    (this.ctx as { waitUntil?: (promise: Promise<unknown>) => void }).waitUntil?.(ringing);
  }

  async unpin(grantId: string): Promise<void> {
    this.sql.exec("delete from agent_focus where grant_id = ?", grantId);
    this.broadcast({ type: "pin", grant_id: grantId, pin: null });
  }

  /** The person's own name for an agent (TIN-356); empty clears it, back to the agent's or the default. */
  async renameGrant(grantId: string, raw: unknown): Promise<{ ok: boolean }> {
    if (!this.grants().some((g) => g.id === grantId)) return { ok: false };
    this.sql.exec("update grants set owner_name = ? where id = ?", cleanName(raw), grantId);
    this.broadcast({ type: "grants" });
    return { ok: true };
  }

  /**
   * The person's answer to a shared URL (TIN-358). split: a new agent and URL for the newcomer, the
   * old URL stays with the first product. adopt: the newcomer is this agent now; the name it gave
   * itself and its client's title and icon go, the person's name for it stays.
   */
  async resolveConflict(grantId: string, action: unknown): Promise<{ ok: boolean; grant?: Grant }> {
    const g = this.grants().find((x) => x.id === grantId);
    if (!g?.conflict || (action !== "split" && action !== "adopt")) return { ok: false };
    if (action === "adopt") {
      this.sql.exec("update grants set client_name = ?, client_ua = ?, client_icon = null, client_title = null, agent_name = null, conflict = null where id = ?", g.conflict.client_name, g.conflict.user_agent, grantId);
      this.log("conflict_adopted", grantId, { client_name: g.conflict.client_name });
      this.broadcast({ type: "grants" });
      return { ok: true };
    }
    // A new URL is a direct agent: only where Pulse offers the Direct profile.
    if (!this.offers("direct") || this.directFull()) return { ok: false };
    this.sql.exec("update grants set conflict = null where id = ?", grantId);
    const fresh = await this.addAgentGrant();
    this.log("conflict_split", grantId, { client_name: g.conflict.client_name, new_grant: fresh.id });
    return { ok: true, grant: fresh };
  }

  /** Whether the person already has MAX_DIRECT_GRANTS Direct grants (Signals' cap, TIN-607): the page offers no more. */
  private directFull(): boolean {
    return this.linkGrants().filter((x) => x.path === "direct").length >= MAX_DIRECT_GRANTS;
  }

  /** The Add buttons' way in: a new Direct agent, or `too_many` at the cap. */
  async tryAddAgent(): Promise<{ ok: boolean; error?: "too_many"; grant?: Grant }> {
    return this.directFull() ? { ok: false, error: "too_many" } : { ok: true, grant: await this.addAgentGrant() };
  }

  /** The restricted button's way in: the region's agent (made once), or `too_many` at the cap when it would be a new one. */
  async tryAddRestricted(region: Region): Promise<{ ok: boolean; error?: "too_many"; grant?: Grant }> {
    const exists = this.grants().some((g) => g.regions?.length === 1 && g.regions[0] === region);
    return !exists && this.directFull() ? { ok: false, error: "too_many" } : { ok: true, grant: await this.addRestrictedGrant(region) };
  }

  /**
   * The landing hero's agent (TIN-1070, design TIN-1063 § 4 rule 3): the sandbox's one hero grant, made on the hero's
   * first open and returned as it is on every later one, so the hero's call is idempotent. Only a grant that still
   * qualifies is returned: unrestricted, Direct (no dock link, not made for a dock). Revoked, it is gone, and the next
   * open makes a new one. A new one counts against MAX_DIRECT_GRANTS like any Direct agent. The flag is written in the
   * statement that makes the grant, so no failure between two writes can leave a hero grant the hero does not find.
   * Making it also sets the view to the hero's overview (while the person shares the view), in the same synchronous
   * work: an answer lost on the way still leaves get_current_view naming the screen (fix round 2, B-2). Returning an
   * existing one never touches the view, so a reload does not undo a view reported since.
   */
  async ensureEmbedGrant(): Promise<{ ok: boolean; error?: "too_many"; grant?: Grant; made?: boolean }> {
    const found = this.sql
      .exec<{ id: string }>("select id from grants where embed = 1 and regions is null and (dock is null or dock = 0) and id not in (select grant_id from hub_links) order by created_at limit 1")
      .toArray()[0];
    const existing = found ? this.grants().find((g) => g.id === found.id) : undefined;
    if (existing) return { ok: true, grant: existing, made: false };
    if (this.directFull()) return { ok: false, error: "too_many" };
    return { ok: true, grant: await this.addAgentGrant(true), made: true };
  }

  /** Another agent with full access: one URL and one mark per client, so each client's behaviour is measured apart. */
  async addAgentGrant(embed = false): Promise<Grant> {
    const g = newDirectGrant();
    const direct = this.linkGrants().filter((x) => x.path === "direct").map((x) => x.id);
    const n = this.grants().filter((x) => !x.regions && direct.includes(x.id)).length + 1;
    this.sql.exec("insert into grants (id, secret, label, regions, created_at, embed) values (?, ?, ?, null, ?, ?)", g.id, g.secret, `Agent ${n}`, g.created_at, embed ? 1 : null);
    if (embed) this.storeView(EMBED_VIEW);
    this.broadcast({ type: "grants" });
    return this.grants().find((x) => x.id === g.id)!;
  }

  async addRestrictedGrant(region: Region): Promise<Grant> {
    const existing = this.grants().find((g) => g.regions?.length === 1 && g.regions[0] === region);
    if (existing) return existing;
    const g = newDirectGrant();
    this.sql.exec(
      "insert into grants (id, secret, label, regions, created_at) values (?, ?, ?, ?, ?)",
      g.id, g.secret, `Restricted agent (${region.toUpperCase()} only)`, JSON.stringify([region]), g.created_at,
    );
    this.broadcast({ type: "grants" });
    return this.grants().find((x) => x.id === g.id)!;
  }

  /**
   * A dock drop confirms an existing pairing or requests Connect in the dock. Only the owner's
   * /connect/dock route asks for consent and takes its nonce to make a grant with a connect ticket.
   */
  async pairHub(sid: string, origin: string, raw: unknown, connect = false, native = false): Promise<PairHubAnswer> {
    if (this.env.APC_V2 !== "1" || !this.offers("dock")) return { ok: false, error: "not_available" };
    // The hub allowlist (M1, APC 0.10), on the drop and again on the Allow: both are this request. The hub is parsed,
    // must be a bare https origin on HUB_ORIGINS, and the hub calls below go to that parsed origin (M9).
    const drop = parseDockDrop(raw, hubAllowlist(this.env));
    if (!drop.ok) return { ok: false, error: drop.error === "hub_not_allowed" ? "hub_not_allowed" : "invalid" };
    const b = raw as { region?: unknown; target?: unknown; consent?: unknown };
    const { hub, agent, ticket } = drop;
    // One drop of an agent at a time (Grok on #123; M5): a second request while the first waits on the hub (a double-clicked
    // Allow) changes nothing, so it can neither ask for consent again nor drop the grant the first is making. The
    // grant's stored in_flight state says the same after a restart (pairHubOnce).
    const key = `${hub} ${agent}`;
    if (this.pairing.has(key)) return { ok: false, error: "pairing_in_progress" };
    this.pairing.add(key);
    try {
      return await this.pairHubOnce(sid, origin, hub, agent, ticket, b.region, b.target, b.consent, connect, native);
    } finally {
      this.pairing.delete(key);
    }
  }

  // ---- a dock grant's lifecycle (APC 0.10, TIN-892) ----

  /**
   * The clock of the dock grant's limits (T_ack, T_connect, the code's expiry): the wall clock, plus an offset
   * that only a test moves (`advanceDockClock`, the conformance suite's time seam). No route of the Worker
   * reaches that method, so in production the offset is always 0.
   */
  private dockSkewMs = 0;
  private dockNow(): number {
    return Date.now() + this.dockSkewMs;
  }
  /** The time seam, for tests only: the dock grant's clock moves `ms` forward. The Worker never calls it. */
  async advanceDockClock(ms: number): Promise<void> {
    this.dockSkewMs += Math.max(0, ms);
  }
  /**
   * The consent that stands for a dock agent: the newest drop's (APC 0.10, "one pending pairing"). A newer drop
   * replaces it, so the Allow on an older consent fails closed (`consent_expired`).
   */
  private latestConsent(hub: string, agent: string): string | null {
    return this.sql.exec<{ nonce: string }>("select nonce from dock_consents where hub = ? and agent = ?", hub, agent).toArray()[0]?.nonce ?? null;
  }

  private dockRows(): DockLink[] {
    return this.sql.exec<DockLink>("select hub, agent, grant_id, state, secret_hash, allowed_at, acked_at, pairing_code, pairing_expires_at, pairing_id, declared from hub_links").toArray();
  }
  private dockRow(grantId: string): DockLink | null {
    return this.dockRows().find((l) => l.grant_id === grantId) ?? null;
  }
  /**
   * Ends every dock grant past its time (MUST, APC 0.10): still in flight T_ack after the Allow, or still in handoff
   * T_connect after the hub's acknowledgement. Synchronous, and run before anything reads a dock grant, so an overdue
   * grant is never served, listed or moved on.
   */
  private sweepDock(): void {
    const now = this.dockNow();
    for (const l of this.dockRows()) if (dockStateNow(l, now) === "ended") this.endDockGrant(l.grant_id, l.state === "in_flight" ? "no_acknowledgement" : "not_connected");
    // A grant made for a dock whose link is missing (a write that failed half-way) is not a grant: it ends.
    for (const g of this.sql.exec<{ id: string }>("select id from grants where dock = 1 and id not in (select grant_id from hub_links)").toArray()) this.endDockGrant(g.id, "no_link");
  }
  /** A dock's grant ends: it goes with its pins and its link, and its MCP URL answers 404. Synchronous. */
  private endDockGrant(grantId: string, why: string): void {
    this.links.forget(grantId);
    this.wake.purge(grantId);
    this.purgeEvents(grantId);
    this.waitSlots.forget(grantId);
    this.sql.exec("delete from agent_focus where grant_id = ?", grantId);
    this.sql.exec("delete from hub_links where grant_id = ?", grantId);
    this.sql.exec("delete from grants where id = ?", grantId);
    this.log("hub_revoked", grantId, { why });
    this.broadcast({ type: "grants" });
  }
  /**
   * A give-back (M7, APC 0.10): ends the dock grant whose secret hashes to `hash`, in flight, in handoff or live.
   * A revoked grant has no link left, so it stays revoked; an ended one is gone. One synchronous step. It never
   * opens or extends a sandbox: it reads one table.
   */
  async endDockGrantBySecretHash(hash: string): Promise<boolean> {
    const row = this.sql.exec<{ grant_id: string }>("select grant_id from hub_links where secret_hash = ?", hash).toArray()[0];
    if (!row) return false;
    this.endDockGrant(row.grant_id, "given_back");
    return true;
  }
  /**
   * Cancel on the waiting card (APC 0.10): a revoke, allowed only in handoff, before the dock connected and so before
   * any call was served. The state check and the revoke are one synchronous step (the grant's secret hash is on its
   * link, so nothing is awaited between them): an `initialize` that committed first wins, and Cancel is refused; a
   * Cancel that ran first wins, and that `initialize` gets the revoked answer.
   */
  async cancelDockGrant(grantId: string): Promise<{ ok: boolean; error?: string }> {
    this.sweepDock();
    const link = this.dockRow(grantId);
    if (!link) return { ok: false, error: "unknown_grant" };
    if (link.state !== "handoff" || !link.secret_hash) return { ok: false, error: "not_cancellable" };
    this.revokeNow(grantId, link.secret_hash, new Date().toISOString(), { cancelled: true });
    this.broadcast({ type: "grants" });
    return { ok: true };
  }
  /** One grant's revoke, synchronous: the revoked record by its secret's hash, then the grant, its pin and its dock link go. */
  private revokeNow(id: string, hash: string, at: string, note: Record<string, unknown>): void {
    const link = this.sql.exec<{ hub: string; agent: string }>("select hub, agent from hub_links where grant_id = ?", id).toArray()[0];
    this.sql.exec("insert or replace into revoked_grants (secret_hash, grant_id, hub, agent, revoked_at) values (?, ?, ?, ?, ?)", hash, id, link?.hub ?? null, link?.agent ?? null, at);
    this.links.forget(id);
    this.waitSlots.forget(id);
    // Its webhook, hint and decline go, and a POST in flight is cut (TIN-973): a later grant that takes the id starts clean.
    this.wake.purge(id);
    // Its Events subscriptions too (TIN-1084), with a verification or POST in flight aborted.
    this.purgeEvents(id);
    this.sql.exec("delete from agent_focus where grant_id = ?", id);
    this.sql.exec("delete from hub_links where grant_id = ?", id);
    this.sql.exec("delete from grants where id = ?", id);
    this.log("revoked", id, { via: link ? "dock" : "direct", ...note });
  }

  private async pairHubOnce(sid: string, origin: string, hub: string, agent: string, ticket: string, rawRegion: unknown, target: unknown, consent: unknown, connect: boolean, native: boolean): Promise<PairHubAnswer> {
    // Only the Connect page can ask for consent, bound to this ticket.
    const scope = `${agent} ${ticket} connect`;
    const kv = sqlKv(this.sql);
    const targetKey = `connect-target:${hub} ${agent}`;
    if (connect && target === undefined) {
      try {
        const saved = JSON.parse(kv.get(targetKey) ?? "null") as { target: unknown; at: number } | null;
        if (saved && Date.now() - saved.at < 360_000) target = saved.target;
      } catch { /* no remembered target; Connect an app does not need one */ }
    }
    const requestFirst = async (): Promise<PairHubAnswer> => {
      if (native) return { ok: true, status: "native_first_pairing_unsupported" };
      const answer = await requestConnect(hub, { ticket, agent, app: { origin } }, hubCallOptions(this.env));
      if (!answer.ok) return { ok: false, error: answer.error };
      kv.put(targetKey, JSON.stringify({ target, at: Date.now() }));
      return { ok: true, status: "connect_requested" };
    };
    /** The person has not said yes here for this agent: the page asks, with this nonce and the pairing code (APC 0.9). */
    const askFirst = (): PairHubAnswer => {
      const asked = this.consent.ask(hub, scope);
      // This consent replaces any older one for the same dock and agent: only its nonce pairs from now on.
      this.sql.exec("insert into dock_consents (hub, agent, nonce) values (?, ?, ?) on conflict(hub, agent) do update set nonce = excluded.nonce", hub, agent, asked.nonce);
      return { ok: false, error: CONSENT_REQUIRED, consent: asked.nonce, pairing_code: asked.pairing_code, ...(linked ? { replaces: true } : {}) };
    };
    this.sweepDock();
    const linkOf = () => this.sql.exec<{ grant_id: string }>("select grant_id from hub_links where hub = ? and agent = ?", hub, agent).toArray()[0];
    const linked = linkOf();
    if (linked && !connect) {
      const before = this.dockRow(linked.grant_id);
      // An Allow for this agent is still waiting on the hub (APC 0.10): one pairing at a time, also after a restart
      // lost the in-memory lock. Past T_ack the sweep above ended it, and the drop asks again.
      if (before?.state === "in_flight") return { ok: false, error: "pairing_in_progress" };
      // Past the stored expiry the code is dead whatever the hub says (APC 0.10): the grant ends before the hub is
      // asked, so /apc/confirm does not spend the drag's ticket and the fresh consent (from 0.13, the hub's Connect) can use it.
      const stored = before?.state === "handoff" ? this.pairingOf(linked.grant_id) : null;
      if (stored && Date.parse(stored.expires_at) <= this.dockNow()) {
        this.endDockGrant(linked.grant_id, "code_expired");
        return requestFirst();
      }
      // Already handed to the dock: the hub must still say so (TIN-389). If it does not, the grant goes and the person is asked again.
      const grant = this.grants().find((g) => g.id === linked.grant_id);
      const mcpUrl = grant ? `${origin}/mcp/${sid}/${grant.secret}` : null;
      // The grant's ring key (TIN-962): from the exact MCP URL this call sends, worked out before it.
      const key = mcpUrl ? await ringKey(mcpUrl) : null;
      const answer = grant && mcpUrl ? await confirmWithHub(hub, { ticket, agent, mcp_url: mcpUrl }, hubCallOptions(this.env)) : ({ ok: false, error: "not_paired" } as const);
      // Everything below is synchronous: the grant is read again, since a Cancel, a Revoke, a give-back or its time
      // running out may have taken it while the hub answered.
      this.sweepDock();
      const now = linkOf()?.grant_id === linked.grant_id ? this.dockRow(linked.grant_id) : null;
      if (!answer.ok) {
        if (answer.error !== "not_paired") return { ok: false, error: answer.error };
        // The dock no longer pairs them: end the grant and request Connect with the unspent ticket.
        if (now) this.endDockGrant(linked.grant_id, "not_paired");
        return requestFirst();
      }
      // Gone while the hub answered. The ticket is spent: the person drags the agent again.
      if (!now) return { ok: false, error: "pairing_ended" };
      // A grant paired before the ring learns its address here (TIN-962), still this same grant.
      if (answer.ring && key) this.sql.exec("update hub_links set ring_url = ?, ring_id = ?, ring_key = ? where grant_id = ?", answer.ring.url, answer.ring.id, key, linked.grant_id);
      this.sql.exec("update grants set client_icon = coalesce(?, client_icon) where id = ?", pickClientIcon([{ src: answer.agent.icon }]), linked.grant_id);
      if (now.state === "handoff") {
        if (answer.status === "paired") {
          // The dock took the code and is connecting (APC 0.10): the grant stays in handoff, since only the hub's
          // initialize makes it live. The page hides the code and says so; the pin waits for the grant to be live.
          this.sql.exec("update hub_links set pairing_code = null, pairing_expires_at = null where grant_id = ? and state = 'handoff'", linked.grant_id);
          this.broadcast({ type: "grants" });
          const pinned = await this.pin(linked.grant_id, target);
          return { ok: true, grant_id: linked.grant_id, status: "connecting", ...(pinned.ok ? {} : { pin_error: pinned.error ?? "pin_failed" }) };
        }
        // Still pending at the dock. With the stored expiry ahead, the page shows the same code and the time left: no
        // new consent, no new code, and the drop's target replaces the pin. Past it, the grant ends and the person is asked again.
        const pairing = this.pairingOf(linked.grant_id);
        if (!pairing || Date.parse(pairing.expires_at) <= this.dockNow()) {
          this.endDockGrant(linked.grant_id, "code_expired");
          return requestFirst();
        }
        const pinned = await this.pin(linked.grant_id, target);
        return { ok: true, grant_id: linked.grant_id, status: "pending", pairing, ...(pinned.ok ? {} : { pin_error: pinned.error ?? "pin_failed" }) };
      }
      const pinned = await this.pin(linked.grant_id, target);
      return { ...pinned, grant_id: linked.grant_id, status: answer.status };
    }
    // A drop can only request Connect, even if it carries a nonce from the Connect page.
    if (!connect) return requestFirst();
    // Only the Connect page makes a grant, with the nonce proving consent there.
    const region = (REGIONS as readonly string[]).includes(rawRegion as string) ? (rawRegion as Region) : null;
    const { id, secret, created_at } = newDirectGrant();
    // Before anything is written: the secret's hash, which the link keeps for a give-back and for Cancel.
    const hash = await secretHash(secret);
    // A Connect visit asks anew. Only its newest consent can authorize the Allow.
    if (consent === undefined || consent === null) return askFirst();
    // Used or not, a nonce that was sent goes: it works once.
    if (this.latestConsent(hub, agent) !== consent) return (this.consent.takeConsent(consent, hub, scope), { ok: false, error: "consent_expired" });
    const taken = this.consent.takeConsent(consent, hub, scope);
    this.sql.exec("delete from dock_consents where hub = ? and agent = ?", hub, agent);
    // A used, timed-out or mismatched Connect nonce fails closed.
    if (!taken.ok) return { ok: false, error: "consent_expired" };
    // A re-Connect replaces an existing grant only after the hub acknowledges the new pairing, so a refused
    // call leaves the working grant untouched. While replacing, hub_links still holds the old row under (hub, agent).
    const replacing = linkOf();
    if (!replacing) {
      // In flight (APC 0.10): the grant and its link exist before the hub hears of them, and answer 404 to everything
      // until the hub's acknowledgement. One synchronous step with the consent taken above.
      // Two statements, safe if the second fails: the grant carries `dock = 1` from its own insert, so without its link
      // it is never served as a Direct grant (sweepDock ends it before any lookup), and here it is taken back at once.
      this.sql.exec(
        "insert into grants (id, secret, label, regions, created_at, dock) values (?, ?, ?, ?, ?, 1)",
        id, secret, `Via dock${region ? ` (${region.toUpperCase()} only)` : ""}`, region ? JSON.stringify([region]) : null, created_at,
      );
      try {
        this.sql.exec(
          "insert into hub_links (hub, agent, grant_id, pairing_id, created_at, pairing_code, pairing_expires_at, state, secret_hash, allowed_at, acked_at) values (?, ?, ?, null, ?, ?, null, 'in_flight', ?, ?, null)",
          hub, agent, id, new Date().toISOString(), taken.pairing_code, hash, this.dockNow(),
        );
      } catch (error) {
        try {
          this.sql.exec("delete from grants where id = ?", id);
        } catch {
          // the storage is failing: the orphan ends when it is next looked at
        }
        throw error;
      }
    }
    const allowedAt = this.dockNow();
    // No lock is held across the call (M5): for a first pairing the row above says a pairing is under way; on a
    // re-Connect the existing link remains untouched until the hub acknowledges the new pairing.
    const mcpUrl = `${origin}/mcp/${sid}/${secret}`;
    // The grant's ring key (TIN-962): from the exact MCP URL this call sends, worked out before it.
    const key = await ringKey(mcpUrl);
    const answer = await pairWithHub(hub, { ticket, agent, app: { name: "Pulse", origin }, mcp_url: mcpUrl, pairing_code: taken.pairing_code }, hubCallOptions(this.env));
    // Synchronous from here to the answer.
    // By the secret's hash, never the id alone: a grant that went meanwhile, and whose id a later one took, is not this one.
    const mine = () => this.sql.exec("select 1 from hub_links where grant_id = ? and secret_hash = ?", id, hash).toArray().length > 0;
    if (!answer.ok) {
      if (!replacing && mine()) this.endDockGrant(id, answer.error);
      return { ok: false, error: answer.error };
    }
    const at = this.dockNow();
    const pairing: DockPairing = { code: taken.pairing_code, expires_at: new Date(at + PAIRING_CODE_TTL_MS).toISOString() };
    const title = cleanName(answer.agent.name);
    const icon = pickClientIcon([{ src: answer.agent.icon }]);
    if (replacing) {
      const current = linkOf();
      if (at - allowedAt >= DOCK_TIMES.ackMs || current?.grant_id !== replacing.grant_id) {
        return { ok: false, error: "pairing_ended" };
      }
      this.endDockGrant(replacing.grant_id, "reconnect");
      this.sql.exec(
        "insert into grants (id, secret, label, regions, created_at, dock, client_title, client_icon) values (?, ?, ?, ?, ?, 1, ?, ?)",
        id, secret, `Via dock${region ? ` (${region.toUpperCase()} only)` : ""}`, region ? JSON.stringify([region]) : null, created_at, title, icon,
      );
      try {
        this.sql.exec(
          "insert into hub_links (hub, agent, grant_id, pairing_id, created_at, pairing_code, pairing_expires_at, state, secret_hash, allowed_at, acked_at, declared) values (?, ?, ?, ?, ?, ?, ?, 'handoff', ?, ?, ?, ?)",
          hub, agent, id, answer.pairing_id, new Date().toISOString(), taken.pairing_code, pairing.expires_at, hash, allowedAt, at, answer.binding ? 1 : 0,
        );
      } catch (error) {
        try {
          this.sql.exec("delete from grants where id = ?", id);
        } catch {
          // the storage is failing: the orphan ends when it is next looked at
        }
        throw error;
      }
    } else {
      // The acknowledgement moves the grant to handoff only if it is still in flight and within T_ack, in one statement
      // (APC 0.10): a give-back or a Revoke that landed during the call, or T_ack, wins, and the grant stays as they left it.
      const moved = this.sql
        // The binding is written in the same statement (M10, APC 0.12): only this move writes it, so it never changes.
        .exec("update hub_links set state = 'handoff', acked_at = ?, pairing_id = ?, declared = ?, pairing_expires_at = ? where grant_id = ? and secret_hash = ? and state = 'in_flight' and allowed_at > ? returning grant_id", at, answer.pairing_id, answer.binding ? 1 : 0, pairing.expires_at, id, hash, at - DOCK_TIMES.ackMs)
        .toArray().length === 1;
      if (!moved) {
        if (mine()) this.endDockGrant(id, "no_acknowledgement");
        return { ok: false, error: "pairing_ended" };
      }
      // The agent's mark from the hub (TIN-388), so its first pin shows its logo; initialize keeps it current.
      this.sql.exec("update grants set client_title = ?, client_icon = ? where id = ?", title, icon, id);
    }
    if (answer.ring) this.sql.exec("update hub_links set ring_url = ?, ring_id = ?, ring_key = ? where grant_id = ?", answer.ring.url, answer.ring.id, key, id);
    this.log("hub_paired", id, { hub, agent });
    this.broadcast({ type: "grants" });
    // Handed to the hub and waiting for the code in the dock, whatever the pin does: a pin that failed is said apart.
    kv.delete(targetKey);
    const pinned = target === undefined ? { ok: true } : await this.pin(id, target);
    return { ok: true, grant_id: id, status: "pending", pairing, ...(pinned.ok ? {} : { pin_error: pinned.error ?? "pin_failed" }) };
  }

  /** The code a dock grant waits on, while it waits (APC 0.9). */
  private pairingOf(grantId: string): DockPairing | null {
    const l = this.sql.exec<{ pairing_code: string | null; pairing_expires_at: string | null }>("select pairing_code, pairing_expires_at from hub_links where grant_id = ?", grantId).toArray()[0];
    return l?.pairing_code && l.pairing_expires_at ? { code: l.pairing_code, expires_at: l.pairing_expires_at } : null;
  }

  /**
   * A dock's hub gives back the grant Pulse made for it (TIN-388), on unpair or deny in the dock: by the secret,
   * for callers that hold it (tests; the Worker's /apc/revoke goes by its hash, `endDockGrantBySecretHash`).
   * Only grants made for a dock can be given back this way.
   */
  async revokeHubGrant(secret: string): Promise<{ ok: boolean }> {
    return { ok: await this.endDockGrantBySecretHash(await secretHash(secret)) };
  }

  /**
   * Revoke from the app (APC 0.2, TIN-577): the person cuts an agent from Pulse itself, whichever way it
   * came (its own URL, or a dock's hub). It holds at once and calls nobody, so it holds with the hub
   * down: the grant, its pin and its dock link go, and its MCP URL answers 403 "revoked" from then on
   * (mcp()), with a call already running ending the same way (instrument()). It never comes back by
   * itself: a dock agent dropped here again asks the person, as a new one does. A dock grant in flight or
   * in handoff is revoked the same way (APC 0.10: revoked comes before every other state).
   */
  async revokeGrant(grantId: string): Promise<{ ok: boolean; error?: string }> {
    // A linked agent (apc_link, APC 0.4) is one agent with two grants: Revoke cuts both.
    const partner = this.links.partnerOf(grantId);
    const targets = this.grants().filter((g) => g.id === grantId || g.id === partner);
    if (!targets.some((g) => g.id === grantId)) return { ok: false, error: "unknown_grant" };
    const hashes = await Promise.all(targets.map(async (g) => [g, await secretHash(g.secret)] as const));
    // Everything below is synchronous storage work: nothing runs between the check and the deletes.
    if (!this.grants().some((g) => g.id === grantId)) return { ok: false, error: "unknown_grant" };
    const at = new Date().toISOString();
    // By the secret, never the id alone: a grant that went and whose id a later one took is not this one.
    for (const [g, hash] of hashes) if (this.holds(g.secret)) this.revokeNow(g.id, hash, at, g.id === grantId ? {} : { with: grantId });
    this.broadcast({ type: "grants" });
    return { ok: true };
  }

  // ---- Wake on pin in Direct mode (TIN-973, experimental): the owner's routes. Nothing here is logged: the events go to the page. ----

  /** The grant the owner's wake routes name: a Direct grant of this sandbox, or null. */
  private wakeGrant(grantId: unknown): string | null {
    if (typeof grantId !== "string" || !GRANT_ID.test(grantId)) return null;
    this.sweepDock();
    return this.isDirect(grantId) ? grantId : null;
  }
  /** The person pastes the Grok Bot webhook's URL and key for a Grok bot Direct agent. A new one starts clean. */
  async setWake(grantId: string, body: unknown): Promise<{ ok: boolean; error?: string }> {
    const id = this.wakeGrant(grantId);
    if (!id) return { ok: false, error: "unknown_grant" };
    const r = this.wake.set(id, body);
    return r.ok ? r : { ok: false, error: r.error === "unknown" ? "unknown_grant" : r.error };
  }
  /** Turn off: the webhook and its key go; the day's budget stays. */
  async clearWake(grantId: string): Promise<{ ok: boolean; error?: string }> {
    const id = this.wakeGrant(grantId);
    if (!id) return { ok: false, error: "unknown_grant" };
    this.wake.clear(id);
    return { ok: true };
  }
  /** Send a test now: one per 10 s, counted in the day's budget. One POST, never retried. */
  async testWake(grantId: string): Promise<{ ok: boolean; error?: string; status?: "ok" | "broken" | "error" }> {
    const id = this.wakeGrant(grantId);
    if (!id) return { ok: false, error: "unknown_grant" };
    return this.wake.test(id);
  }

  /**
   * The pin notice's Turn off (TIN-1084, M10): the owner ends one subscription of one of this sandbox's Direct grants.
   * Its row goes and a verification or POST in flight for it is aborted, synchronously.
   */
  async turnOffEvents(grantId: string, subscriptionId: string): Promise<{ ok: boolean; error?: string }> {
    const id = this.wakeGrant(grantId);
    if (!id) return { ok: false, error: "unknown_grant" };
    if (typeof subscriptionId !== "string" || !SUBSCRIPTION_ID.test(subscriptionId)) return { ok: false, error: "unknown_subscription" };
    const store = this.eventsStore();
    if (!store.get(id, subscriptionId)) return { ok: false, error: "unknown_subscription" };
    store.remove(id, subscriptionId);
    this.log("events_off", id, {});
    this.broadcast({ type: "grants" });
    return { ok: true };
  }

  /** The person unlinks an agent in the bar (apc_link, APC 0.4): the link goes, both grants stay. */
  async unlinkGrant(grantId: string): Promise<{ ok: boolean }> {
    const partner = this.links.unlink(grantId);
    if (!partner) return { ok: false };
    this.log("unlinked", grantId, { with: partner });
    this.broadcast({ type: "grants" });
    return { ok: true };
  }

  /**
   * When the person revoked the grant with this secret in the app, or null. Always by the secret's hash, for a
   * new request and for a call in flight alike (TIN-606): a grant id is short, and a later grant may reuse a
   * revoked one's, so an id never says whether this grant was revoked.
   */
  private revokedAt(hash: string): string | null {
    return this.sql.exec<{ revoked_at: string }>("select revoked_at from revoked_grants where secret_hash = ?", hash).toArray()[0]?.revoked_at ?? null;
  }
  /** The grant with this secret is still live: this grant, never a later one that took its id. */
  private holds(secret: string): boolean {
    return this.sql.exec("select 1 from grants where secret = ?", secret).toArray().length > 0;
  }

  // (a dock grant's end is endDockGrant, above)

  private allEvents(): LoggedEvent[] {
    return this.sql
      .exec<{ id: number; at: string; type: string; grant_id: string | null; data: string }>("select * from events order by id")
      .toArray()
      .map((e) => ({ id: e.id, at: e.at, type: e.type, grant_id: e.grant_id, ...(JSON.parse(e.data) as Record<string, unknown>) }));
  }

  /** The event log as JSON lines, oldest first. */
  async eventsJsonl(): Promise<string> {
    return this.allEvents()
      .map((e) => JSON.stringify(e) + "\n")
      .join("");
  }

  /** What each agent did with APC: one row of the client compatibility matrix per grant. */
  async compat(): Promise<CompatRow[]> {
    return compatSummary(this.grants(), this.allEvents());
  }

  // ---- fetch: the MCP endpoint and the owner's WebSocket ----

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/ws")) {
      const owner = this.meta("owner");
      if (!owner || request.headers.get("x-apc-owner") !== owner) return new Response("forbidden", { status: 403 });
      if (request.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ accepted_at: Date.now() });
      // A wait already open (APC 0.11): the new page hears its open first, as if it had been there.
      for (const message of this.waitsNow()) pair[1].send(JSON.stringify(message));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const match = url.pathname.match(/^\/mcp\/([^/]+)\/([0-9a-f]{32})$/);
    if (match) return this.mcp(request, match[1]!, match[2]!, url.origin);
    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(): Promise<void> {
    // The page only listens.
  }

  private async mcp(request: Request, sid: string, secret: string, origin: string): Promise<Response> {
    if (!(await this.alive())) return Response.json({ error: "sandbox_expired" }, { status: 404 });
    // The secret's hash, before the grant is looked up: what says whether this grant was revoked, now and during its calls.
    const hash = await secretHash(secret);
    // The body, before the grant is looked up: from that lookup to the gate's answer (and the commit of an
    // initialize) nothing is awaited, so no Cancel, Revoke or give-back can run in between (APC 0.10).
    // Read once and bounded (MCP_BODY_MAX_BYTES), whoever asks: a caller with no grant cannot make Pulse read more.
    let rpcBody: unknown = null;
    if (request.method === "POST") {
      const read = await readMcpBody(request);
      if (!read) return bodyTooLarge();
      rpcBody = read.json;
      request = read.request;
    }
    const host = new URL(origin).host;
    /** What this URL answers once its grant is gone: the revoked answer if the person revoked it (APC 0.2), 404 otherwise (never made, or ended). */
    const gone = (): Response => {
      const revokedAt = this.revokedAt(hash);
      return revokedAt ? revokedResponse(host, revokedAt) : Response.json({ error: "unknown_grant" }, { status: 404 });
    };
    // A dock grant past T_ack or T_connect has ended (APC 0.10), and one whose link is missing is none: gone before the lookup.
    this.sweepDock();
    const grant = this.grants().find((g) => g.secret === secret);
    const link = grant ? this.dockRow(grant.id) : null;
    // Pulse implements Dock: a hub introducing itself to a non-Dock grant (M12, APC 0.12) gets 404 before anything else, a
    // revoked Direct grant included, and nothing changes. Whether it is a Dock grant is Pulse's own record (the link,
    // or the revoked row's hub), never this request.
    const directGrant = grant ? !link : this.sql.exec("select 1 from revoked_grants where secret_hash = ? and hub is null", hash).toArray().length > 0;
    if (directGrant) {
      const refused = directGrantGate(rpcBody);
      if (refused) return refused;
    }
    // Revoked: 403 with the answer, whatever the method (checked before the method), so the holder can say so.
    if (!grant) return gone();
    // Agent traffic on a grant that is not live yet extends nothing (APC 0.10): the sandbox's life is not touched by it.
    // And only a POST that carries a tools/call extends it (M9, D8, TIN-1084): initialize, tools/list, events/*,
    // server/discover and notifications never do.
    let extendsLife = extendsSandboxLife(rpcBody);
    // A dock grant answers by its state (APC 0.10, dockGrantGate): 404 in flight; in handoff only initialize, ping and
    // tools/list are served, and a tools/call gets the `pairing` error; live, everything. A gated answer is built here,
    // before the log, the links, presence and the transport, so it carries no attention, then, apc_link or app data.
    if (link) {
      // The binding (M11, APC 0.12): every initialize must carry this pairing's id and agent, or it is a 404.
      const binding = { pairing_id: link.pairing_id, agent: link.agent, declared: link.declared === 1 };
      const gate = dockGrantGate((link.state ?? "live") as DockStored, request.method === "POST" ? rpcBody : null, { host, binding });
      if (!gate.serve) return gate.response;
      if (gate.commits) {
        // The hub's first initialize (the dock owner's yes) makes the grant live: one conditional statement, and no
        // result unless it committed. A storage failure answers HTTP 500, so the hub's introduction fails visibly.
        let committed: boolean;
        try {
          committed = this.sql.exec("update hub_links set state = 'live', pairing_code = null, pairing_expires_at = null where grant_id = ? and state = 'handoff' returning grant_id", grant.id).toArray().length === 1;
        } catch {
          return Response.json({ error: "internal_error" }, { status: 500, headers: { "cache-control": "no-store" } });
        }
        // Not committed: the state that won answers (a Cancel or Revoke: the revoked answer; an end: 404). Nothing runs
        // between the lookup above and this statement, so this is the fail-closed branch, not a path that is taken.
        if (!committed) return gone();
        this.log("hub_connected", grant.id, {});
        this.broadcast({ type: "grants" });
      } else if ((link.state ?? "live") !== "live") {
        // Served in handoff (ping, tools/list): answered, and nothing else.
        extendsLife = false;
      }
    }
    // Stateless: no server-to-client stream (GET) and no session to end (DELETE). 405 is what the spec allows.
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    if (extendsLife) await this.touch();
    const requestSignal = request.signal;
    // A notifications/cancelled in this POST aborts the call it names, running in another POST (APC 0.8).
    this.calls.cancel(grant.id, rpcBody);

    if (request.method === "POST") {
      try {
        const body = rpcBody;
        const messages = Array.isArray(body) ? body : [body];
        const userAgent = (request.headers.get("user-agent") ?? "").slice(0, 120);
        for (const m of messages as Array<{ method?: string; params?: { protocolVersion?: unknown; clientInfo?: { name?: unknown; version?: unknown; icons?: unknown; title?: unknown } } } | null>) {
          if (m?.method === "initialize") {
            const name = m.params?.clientInfo?.name;
            const version = m.params?.clientInfo?.version;
            const protocol = m.params?.protocolVersion;
            const icons = m.params?.clientInfo?.icons;
            const icon = pickClientIcon(icons);
            this.log("initialize", grant.id, {
              client_name: typeof name === "string" ? name.slice(0, 100) : null,
              client_version: typeof version === "string" ? version.slice(0, 40) : null,
              protocol_version: typeof protocol === "string" ? protocol.slice(0, 20) : null,
              user_agent: userAgent,
              icons: Array.isArray(icons) ? icons.length : 0,
              icon_kept: icon !== null,
            });
            if (!link) await this.countSession(request, sid, grant, name, version, protocol, userAgent);
            if (typeof name === "string" && name.length <= 100) {
              if (!this.meta("tour_grant")) this.setMeta("tour_grant", grant.id);
              // A grant from before TIN-364 may hold a generic name with no user agent (Gemini's "mcp") and a
              // warning about its own product ("Gemini"): that product, now known, takes the grant back.
              const sameAsWarned = !!grant.conflict && sameProduct(grant.conflict.client_name, grant.conflict.user_agent, name, userAgent) && productOf(name, userAgent) !== null && productOf(grant.client_name ?? "", grant.client_ua) === null;
              if (!grant.client_name || sameAsWarned || sameProduct(grant.client_name, grant.client_ua, name, userAgent)) {
                this.sql.exec("update grants set client_name = ?, client_icon = ?, client_title = ?, client_ua = ? where id = ?", name, icon, cleanName(m.params?.clientInfo?.title), userAgent, grant.id);
                // A warning raised by this same product (before its user agent was known) no longer applies.
                if (grant.conflict && sameProduct(grant.conflict.client_name, grant.conflict.user_agent, name, userAgent)) {
                  this.sql.exec("update grants set conflict = null where id = ?", grant.id);
                }
              } else {
                // One URL, one agent (TIN-358): a second product does not take the grant over. The page warns the person.
                const conflict: ClientConflict = { client_name: name, client_version: typeof version === "string" ? version.slice(0, 40) : null, user_agent: userAgent, at: new Date().toISOString() };
                this.sql.exec("update grants set conflict = ? where id = ?", JSON.stringify(conflict), grant.id);
                this.log("client_conflict", grant.id, { owner_client: grant.client_name, ...conflict });
              }
              this.broadcast({ type: "grants" });
            }
          } else if (m?.method === "tools/list") {
            this.log("tools_list", grant.id, { user_agent: userAgent });
          } else if (m?.method === "prompts/get") {
            const name = (m.params as { name?: unknown } | undefined)?.name;
            this.log("prompt_get", grant.id, { name: typeof name === "string" ? name.slice(0, 100) : null, user_agent: userAgent });
          }
        }
        // apc_link (APC 0.4): a new MCP session of this grant, by its client (on the Dock path, the one its hub names).
        const arriving = initializeOf(body);
        if (arriving) this.links.arrived(grant.id, linkClient(arriving, this.linkGrants().find((g) => g.id === grant.id)?.path ?? "direct"));
      } catch {
        // not JSON: the transport answers the error
      }
    }

    // The MCP SDK loads only when an agent calls: owner requests and new sandboxes stay light.
    const [{ McpServer }, { WebStandardStreamableHTTPServerTransport }, { CfWorkerJsonSchemaValidator }, { registerApcLinkTool, registerApcPrompts, registerApcTools }, { registerPulseTools }, { PULSE_GUIDE }] = await Promise.all([
      import("@modelcontextprotocol/sdk/server/mcp.js"),
      import("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"),
      import("@modelcontextprotocol/sdk/validation/cfworker"),
      import("@tineira/apc-server"),
      import("./pulse-tools.ts"),
      import("./guide.ts"),
    ]);
    const data = this.data();
    // Wake on pin (TIN-973): a Grok bot agent on a Direct grant, by what its client declares (as this request's initialize
    // just stored it), gets the tool that sets it up and, while no webhook is set and it was not declined, a line offering it.
    const wakeOffer = this.wakeOffered(grant.id);
    const server = new McpServer(
      { name: "pulse-apc-demo", version: SERVER_VERSION },
      {
        instructions: `${APC_INSTRUCTIONS} If you have a name of your own (one your person gave you), call set_agent_name once when you start, so the page shows it on your mark. Pulse is product analytics for a SaaS: customers (external ids cus_NNNN, the same ids the person's billing uses), plans, regions, seats and monthly activity. It holds no revenue data.${wakeOffer && this.wake.offerInInstructions(grant.id) ? ` ${wakeHint(PULSE_WAKE)}` : ""}`,
        jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
      },
    );
    // Which tool this request runs, so a "seen" stamp records how the pin was read.
    const call = { tool: "" };
    // The calls this POST carries, so a later notifications/cancelled can end them; the client hanging up ends them too.
    const inflight = this.calls.track(grant.id, rpcBody);
    this.instrument(server, grant, hash, data, origin, call, (extra) => !!(extra as { signal?: AbortSignal } | undefined)?.signal?.aborted || requestSignal.aborted || inflight.signal.aborted);
    registerApcTools(server, {
      readView: async () => trimView(this.storedView(), grant, data, origin),
      readFocus: async () => resolveFocus(this.focusRow(grant.id), grant, data, origin),
      focusUnread: async () => isUnread(this.focusRow(grant.id)),
      // Seen once delivered (APC 0.8): the exact pin the result carried, never a newer one dropped since.
      markSeen: async (pinnedAt) => {
        const row = this.focusRow(grant.id);
        if (!row || row.pinned_at !== pinnedAt || !isUnread(row)) return;
        const seenAt = new Date().toISOString();
        this.sql.exec("update agent_focus set seen_at = ? where grant_id = ? and pinned_at = ?", seenAt, grant.id, pinnedAt);
        this.log("seen", grant.id, { pinned_at: row.pinned_at, seen_at: seenAt, via: call.tool });
        this.broadcast({ type: "pin", grant_id: grant.id, pin: this.focusRow(grant.id) });
      },
      // A grant revoked during a wait ends it at the next poll, as a closed page does; instrument() then answers "revoked".
      pageOpen: async () => (this.holds(grant.secret) ? this.attendance() : false),
      waitSlot: this.waitSlots.for(grant.id),
      // The wait events (APC 0.11): the page shows the agent listening while a wait holds its place, and only then.
      waitPresence: { grantId: grant.id, publish: (event) => this.noteWait(event) },
      signal: AbortSignal.any([request.signal, inflight.signal]),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      waitCeilingS: this.waitCeilingS(),
    });
    registerPulseTools(server, data, grant, origin, this.env.APC_V2 === "1" ? demoMarket().signupCodes : undefined);
    // The agent introduces itself (TIN-356). The person's own name for it stays on top.
    const { z } = await import("zod");
    server.registerTool(
      "set_agent_name",
      {
        title: "Tell Pulse your name",
        description: "If you have a name of your own, call this once when you start: the page shows it on your mark instead of your client's name. Plain text, at most 40 characters. A name the person set for you stays on top.",
        inputSchema: { name: z.string() },
      },
      async ({ name }) => {
        const clean = cleanName(name);
        if (!clean) return toolError("invalid_name", "Give a name of 1 to 40 visible characters.");
        this.sql.exec("update grants set agent_name = ? where id = ?", clean, grant.id);
        this.log("agent_named", grant.id, { name: clean });
        this.broadcast({ type: "grants" });
        const owner = this.grants().find((g) => g.id === grant.id)?.owner_name;
        return toolResult(owner ? { name: clean, shown: owner, note: "The person named you; their name stays on the page." } : { name: clean, shown: clean });
      },
    );
    // apc_link (APC 0.4): where Pulse offers both profiles, the same agent on both paths can show as one.
    if (this.offers("direct") && this.offers("dock")) {
      registerApcLinkTool(server, {
        appName: "Pulse",
        redeem: async (code) => {
          const r = await this.links.redeem(grant.id, code);
          if (r.ok) {
            this.log("linked", grant.id, { with: r.partner });
            this.broadcast({ type: "grants" });
          }
          return r;
        },
      });
    }
    if (wakeOffer) {
      // Where the person pastes the webhook: Pulse's public origin, the Agents screen, this agent's Wake on pin.
      const pasteAt = `${publicOrigin(this.env, request.url) ?? origin}/agents#wake-${grant.id}`;
      server.registerTool(
        WAKE_TOOL_NAME,
        { title: WAKE_TOOL_TITLE, description: wakeToolDescription(PULSE_WAKE), inputSchema: wakeToolShape(PULSE_WAKE), annotations: WAKE_TOOL_ANNOTATIONS },
        // Asked again at the call: a client that stopped declaring Grok bot (another product adopted) gets nothing.
        async (args) => (this.wakeOffered(grant.id) ? this.wake.setup(grant.id, pasteAt, args) : toolError("not_offered", "Wake on pin is for Grok Bot only.")),
      );
    }
    // The manual, for the person to load on purpose (a slash command or a menu item in their client).
    registerApcPrompts(server, PULSE_GUIDE);
    // The pin notice through MCP Events (TIN-1084, experimental), before connect: only while on (the flag and the shapes),
    // and only for a Direct grant (M10): a dock grant, or Pulse with it off, lists no `events` and answers -32601.
    // Whatever the client says it is (M1): a Grok webhook on the grant makes events/subscribe answer -32026 instead.
    const methods = rpcMethods(rpcBody);
    const subscribedBefore = this.events && methods.includes("events/subscribe") ? new Set(this.eventsStore().list(grant.id).map((s) => s.id)) : null;
    if (this.events) {
      registerApcEvents(server, {
        principal: grant.id,
        secretHash: hash,
        // Still this grant, by its secret (a revoked grant whose id a later one took is not it).
        holds: (h) => h === hash && this.holds(grant.secret),
        isDirect: !link && this.isDirect(grant.id),
        // By state, never by client name (M1): a Grok webhook row exists.
        hasWebhook: () => this.wake.isOn(grant.id),
        store: this.eventsStore(),
        now: () => Date.now(),
        expiresAt: () => Number(this.meta("expires_at") ?? 0),
        shapes: this.pinShapes,
        takeSlot: ({ host }) => this.takeVerifySlot(host),
        appName: "Pulse",
        signal: requestSignal,
      });
    }

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    // Answers are always JSON, never a stream: a client that accepts only application/json is fine too.
    const headers = new Headers(request.headers);
    headers.set("accept", "application/json, text/event-stream");
    try {
      const response = await transport.handleRequest(new Request(request, { headers }));
      // The owner's list (M10): a subscription that is new logs its callback's host, never its URL or secret; any
      // events/* request may have changed the list the page shows.
      if (subscribedBefore) {
        for (const s of this.eventsStore().list(grant.id)) {
          if (subscribedBefore.has(s.id)) continue;
          let host: string | null = null;
          try {
            host = new URL(s.url).hostname;
          } catch {
            // never stored unparsed
          }
          this.log("events_subscribed", grant.id, { host });
        }
      }
      if (this.events && methods.some((m) => m.startsWith("events/"))) this.broadcast({ type: "grants" });
      return response;
    } finally {
      inflight.done();
    }
  }

  /**
   * Wrap every tool the server registers: log what came in (for the canary
   * check), attach the attention envelope while the pin is unread and the
   * loop hint while a page is open and the view is shared, measure bytes and latency, and announce
   * the call on the presence channel.
   */
  private instrument(server: McpServer, grant: Grant, hash: string, data: Dataset, origin: string, call: { tool: string }, cancelled: (extra: unknown) => boolean): void {
    const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
    (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, cb: unknown) =>
      register(name, config, async (args: Record<string, unknown>, extra: unknown) => {
        // Revoke from the app (APC 0.2): a call of a grant revoked since its request came in (one of a
        // batch, or the next poll of a wait) gets the revoked answer and nothing of Pulse's. By the grant's
        // secret and its hash, never its id, which a later grant may reuse (TIN-606).
        const cut = (): ToolResult | null => {
          if (this.holds(grant.secret)) return null;
          const revokedAt = this.revokedAt(hash);
          return revokedAt ? revokedToolResult(new URL(origin).host, revokedAt) : toolError("unknown_grant", "This grant no longer exists.");
        };
        const before = cut();
        if (before) return before;
        const started = Date.now();
        const tool = String(name);
        call.tool = tool;
        // A link code is a one-time secret: the log says it came, never what it was.
        this.log("inbound", grant.id, { tool, args: tool === APC_LINK_TOOL ? { code: "(hidden)" } : args });
        this.sql.exec("update grants set last_active_at = ? where id = ?", new Date().toISOString(), grant.id);

        // The page animates an agent's icon while it waits (TIN-350) from the wait events registerApcTools sends (APC 0.11).
        // Counted while in flight, waits included (TIN-973): a pin meanwhile reaches the agent through it, with no wake.
        this.callsInFlight.set(grant.id, (this.callsInFlight.get(grant.id) ?? 0) + 1);
        let result: ToolResult;
        try {
          result = (await (cb as (a: unknown, e: unknown) => Promise<ToolResult>)(args, extra)) as ToolResult;
        } finally {
          const left = (this.callsInFlight.get(grant.id) ?? 1) - 1;
          if (left > 0) this.callsInFlight.set(grant.id, left);
          else this.callsInFlight.delete(grant.id);
        }
        const after = cut();
        if (after) return after;

        const row = this.focusRow(grant.id);
        const focus = resolveFocus(row, grant, data, origin);
        let envelope = 0;
        if (isUnread(row) && focus) {
          const attention = attentionFor(focus);
          result = attachAttention(result, attention);
          envelope = envelopeBytes(attention);
          this.log("envelope_delivered", grant.id, { tool, pinned_at: row.pinned_at, bytes: envelope });
        }
        // The loop hint, while a page is open and the person shares their view. A wait that returned no focus carries its own note and ends the loop.
        const hinted = loopHinted(tool, result.structuredContent?.focus != null, this.attendance(), row?.pinned_at ?? null);
        result = attachThen(result, hinted);
        // apc_link (APC 0.4): at most once per session, the offer to show this agent as one with its other path.
        const offer = result.isError ? null : await this.links.offer(grant.id, tool);
        if (offer) {
          result = attachApcLink(result, offer);
          this.log("link_offered", grant.id, { tool });
        }
        // Wake on pin, offered on the calls an agent makes anyway (TIN-973, as the dock does): Grok bot on a Direct grant only,
        // while off and not declined, once a day; only on a real answer, never on an error, a refused wait or a hung-up call.
        const answered = !result.isError && result.structuredContent?.retry_after_s === undefined;
        if ((tool === "get_current_view" || tool === "wait_for_focus") && answered && !cancelled(extra) && this.wakeOffered(grant.id) && this.wake.hintDue(grant.id)) {
          result = withKey(result, "wake", wakeResultHint(PULSE_WAKE));
        }
        if (row && focus && tool === focus.next && stable(args) === stable(focus.next_args)) {
          const already = this.sql.exec("select 1 from events where type = 'next_read' and grant_id = ? and data like ?", grant.id, `%"pinned_at":"${row.pinned_at}"%`).toArray().length;
          if (!already) this.log("next_read", grant.id, { tool, pinned_at: row.pinned_at });
        }
        this.log("tool_call", grant.id, {
          tool,
          ms: Date.now() - started,
          args_bytes: bytes(args),
          result_bytes: bytes(result.content.map((c) => c.text).join("")),
          envelope_bytes: envelope,
          then_bytes: thenBytes(hinted),
          error: !!result.isError,
        });
        if (result.isError) this.broadcast({ type: "activity" });
        if (!result.isError) {
          const targets = tool === "get_customer" && typeof args.id === "string" ? [{ kind: "customer", id: args.id }] : [];
          this.broadcast({ type: "presence", event: presenceEvent({ grantId: grant.id, tool, kind: "read", targets }) });
        }
        return result;
      });
  }
}

import { DurableObject } from "cloudflare:workers";

/** All of Pulse's webhook POSTs, owner tests included (TIN-997). */
export const WAKE_GLOBAL_DAY_MAX = 2_000;
/** All of Pulse's MCP Events POSTs (pin notices and their retries) per UTC day (TIN-1083): apart from Grok's count. */
export const EVENTS_GLOBAL_DAY_MAX = 2_000;
/** All of Pulse's MCP Events verification POSTs per UTC day (TIN-1083). */
export const VERIFY_GLOBAL_DAY_MAX = 500;
/** Verification POSTs to one destination host per UTC minute, across every sandbox (TIN-1083, M5). */
export const VERIFY_HOST_MINUTE_MAX = 10;

/** One instance, idFromName("global"): synchronous SQLite writes make taking a slot atomic. */
export class WakeBudget extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.storage.sql.exec("create table if not exists wake_days (day text primary key, count integer not null)");
  }

  /**
   * With no scope: Grok's Wake on pin counter, exactly as before. `"events"`: an Events POST. `"verify"` with the
   * callback's host: an Events verification, also under the host's limit per minute. Each scope has its own counters,
   * so one never drains another. A finite number (an old caller's timestamp, ignored) is Grok's call too; anything
   * else (`null`, `true`, an object, an unknown scope) is refused and charges nothing.
   */
  take(scope?: "events" | "verify", host?: string): boolean {
    if (scope === "events" || scope === "verify") return this.#takeEvents(scope, host);
    if (scope !== undefined && !(typeof scope === "number" && Number.isFinite(scope))) return false;
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    const sql = this.ctx.storage.sql;
    sql.exec("delete from wake_days where day < ?", day);
    const rows = sql.exec<{ count: number }>(
      "insert into wake_days (day, count) values (?, 1) on conflict(day) do update set count = count + 1 where count < ? returning count",
      day, WAKE_GLOBAL_DAY_MAX,
    ).toArray();
    return rows.length === 1;
  }

  /** The Events scopes, in tables of their own: Grok's `wake_days` is never read or written here. Not reachable over RPC. */
  #takeEvents(scope: "events" | "verify", host: unknown): boolean {
    if (scope === "verify" && (typeof host !== "string" || !/^[a-z0-9.-]{1,253}$/.test(host))) return false;
    const now = new Date(Date.now()).toISOString();
    const day = now.slice(0, 10);
    const minute = now.slice(0, 16);
    const sql = this.ctx.storage.sql;
    sql.exec("create table if not exists events_days (scope text not null, day text not null, count integer not null, primary key (scope, day))");
    sql.exec("create table if not exists events_verify_minutes (host text not null, minute text not null, count integer not null, primary key (host, minute))");
    sql.exec("delete from events_days where day < ?", day);
    sql.exec("delete from events_verify_minutes where minute < ?", minute);
    const max = scope === "events" ? EVENTS_GLOBAL_DAY_MAX : VERIFY_GLOBAL_DAY_MAX;
    const used = sql.exec<{ count: number }>("select count from events_days where scope = ? and day = ?", scope, day).toArray()[0]?.count ?? 0;
    if (used >= max) return false;
    if (scope === "verify") {
      const perHost = sql.exec<{ count: number }>("select count from events_verify_minutes where host = ? and minute = ?", host, minute).toArray()[0]?.count ?? 0;
      if (perHost >= VERIFY_HOST_MINUTE_MAX) return false;
      sql.exec("insert into events_verify_minutes (host, minute, count) values (?, ?, 1) on conflict(host, minute) do update set count = count + 1", host, minute);
    }
    sql.exec("insert into events_days (scope, day, count) values (?, ?, 1) on conflict(scope, day) do update set count = count + 1", scope, day);
    return true;
  }
}

import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Mount just the built Workers and fixtures a workerd check needs. */
/**
 * `pinNotice` (TIN-1084): Pulse with the pin notice on in this test's config only (its shipped wrangler.json keeps it
 * off): `EVENTS_PIN_NOTICE` "1" and a shape naming the fixture receiver, https://receiver.test/hook/{hex32}. Pulse's
 * outbound fetch reaches the receiver through the `internet` router (outboundService), never the network, so the
 * `https://` callback needs no certificate. `pinNotice.whsec` is the subscriber's secret the receiver checks.
 */
export async function startWorkerd({ pairing = false, site = false, v1 = false, wakeBudget = false, pinNotice = null } = {}) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const siteRoutes = site ? JSON.parse(readFileSync(join(root, "apps/site/wrangler.jsonc"), "utf8")).routes : [];
  const sitePrefixes = siteRoutes.map(({ pattern }) => {
    if (!pattern.startsWith("apc.tineira.com/") || !pattern.endsWith("*") || pattern.slice(0, -1).includes("*")) throw new Error(`unsupported site route: ${pattern}`);
    return pattern.slice("apc.tineira.com".length, -1);
  });
  // Use Pulse's Wrangler and its Miniflare, the same versions as Pulse's build.
  const wranglerPath = createRequire(join(root, "apps/demo/package.json")).resolve("wrangler");
  const fromWrangler = createRequire(wranglerPath);
  const { unstable_getMiniflareWorkerOptions } = await import(pathToFileURL(wranglerPath).href);
  const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(fromWrangler.resolve("miniflare")).href);
  if (typeof unstable_getMiniflareWorkerOptions !== "function" || typeof convertV4MiniflareOptions !== "function" || typeof Miniflare !== "function") {
    throw new Error("wrangler no longer exports unstable_getMiniflareWorkerOptions, or Miniflare convertV4MiniflareOptions: update scripts/dock-pairing.mjs for the new wrangler");
  }

  /** A built Worker as Miniflare runs it: its options from its wrangler.json, its bundle beside it. */
  const builtWorker = (name, configPath) => {
    const path = join(root, configPath);
    if (!existsSync(path)) throw new Error(`${configPath} is missing: run pnpm build first`);
    // The rules wrangler gives are the default ones (ESModule for .js and .mjs); Miniflare 5 takes the modules listed instead.
    const { workerOptions: { modulesRules: _rules, ...workerOptions }, main } = unstable_getMiniflareWorkerOptions(path);
    const dir = dirname(path);
    // Every module of the bundle, entry first, as wrangler deploy uploads them (no_bundle, the ESModule rule): the
    // entry imports its chunks (assets/*.js), some dynamically, which Miniflare would not find by itself.
    const entry = resolve(dir, main ?? "index.js");
    const chunks = readdirSync(dir, { recursive: true })
      .map((f) => resolve(dir, String(f)))
      .filter((f) => /\.m?js$/.test(f) && f !== entry);
    return { ...workerOptions, name, modules: [entry, ...chunks].map((p) => ({ type: "ESModule", path: p })), modulesRoot: dir, outboundService: "internet" };
  };
  const workers = [];
  const services = {};
  const mount = (binding, worker) => {
    workers.push(worker);
    services[binding] = worker.name;
  };
  if (site) mount("SITE", builtWorker("apc-site", "apps/site/dist/apc_site/wrangler.json"));
  // V1 (frozen) only to read its responses back (TIN-1038): nothing else here depends on it. It runs under Pulse's
  // wrangler and Miniflare (above), so a wrangler bump in apps/demo can turn scripts/v1-routes.mjs red.
  if (v1) mount("V1", builtWorker("apc-demo", "apps/v1/dist/apc_demo/wrangler.json"));
  if (pairing || wakeBudget || pinNotice) {
    const pulse = builtWorker("apc-pulse", "apps/demo/dist/apc_pulse/wrangler.json");
    if (pinNotice) pulse.bindings = { ...pulse.bindings, EVENTS_PIN_NOTICE: "1", EVENTS_CALLBACK_SHAPES: "https://receiver.test/hook/{hex32}" };
    mount("PULSE", pulse);
  }
  if (pinNotice) {
    const { build } = fromWrangler("esbuild");
    // The reference library is the server package's own dev dependency (its Events tests use it).
    const standardwebhooks = createRequire(join(root, "packages/server/package.json")).resolve("standardwebhooks");
    const { outputFiles: [bundle] } = await build({
      entryPoints: [join(root, "apps/demo/test/workerd/events-receiver.mjs")],
      bundle: true,
      write: false,
      format: "esm",
      // The browser builds of its dependencies: Web Crypto, no `require("crypto")`.
      platform: "browser",
      alias: { standardwebhooks },
    });
    mount("RECEIVER", {
      name: "events-receiver",
      modules: true,
      compatibilityDate: "2026-10-01",
      script: bundle.text,
      bindings: { WHSEC: pinNotice.whsec },
    });
  }
  if (pairing) {
    mount("SIGNALS", builtWorker("apc-signals", "apps/signals/dist/apc_signals/wrangler.json"));
    const { build } = fromWrangler("esbuild");
    const { outputFiles: [bundle] } = await build({
      entryPoints: [join(root, "apps/demo/test/workerd/stand-in-hub.mjs")],
      bundle: true,
      write: false,
      format: "esm",
      external: ["cloudflare:workers"],
    });
    mount("HUB", {
      name: "stand-in-hub",
      modules: true,
      compatibilityDate: "2026-10-01",
      script: bundle.text,
      durableObjects: { HUB: { className: "Hub", useSQLite: true } },
      outboundService: "internet",
    });
  }

  const internet = {
    name: "internet",
    modules: true,
    compatibilityDate: "2026-10-01",
    script: `export default {
      async fetch(request, env) {
        const { hostname, pathname } = new URL(request.url);
        // V1's zone route, apc.tineira.com/v1*, runs before everything else on the host.
        if (hostname === "apc.tineira.com" && env.V1 && pathname.startsWith("/v1")) return env.V1.fetch(request);
        if (hostname === "apc.tineira.com") {
          // The six zone patterns precede the hub's Custom Domain, query strings included. The hub (apc-dock)
          // lives in tineira/agent-dock: without the stand-in, the rest of the origin goes to the site, as the
          // hub delegates its root to it.
          const site = ${JSON.stringify(sitePrefixes)}.some((prefix) => pathname.startsWith(prefix));
          const service = site ? env.SITE : env.HUB ?? env.SITE;
          if (service) {
            const response = await service.fetch(request);
            if (!env.SITE || !request.headers.has("x-workerd-report-fetch-mode")) return response;
            // Record the mode workerd actually saw; asset routes can return the same HTML in both modes.
            const result = new Response(response.body, response);
            result.headers.set("x-workerd-fetch-mode", request.headers.get("sec-fetch-mode") ?? "absent");
            return result;
          }
        }
        if (hostname === "pulse.apc.tineira.com" && env.PULSE) return env.PULSE.fetch(request);
        if (hostname === "signals.apc.tineira.com" && env.SIGNALS) return env.SIGNALS.fetch(request);
        if (hostname === "receiver.test" && env.RECEIVER) return env.RECEIVER.fetch(request);
        return new Response("no network in this test: " + hostname, { status: 502 });
      },
    };`,
    serviceBindings: services,
  };
  if (wakeBudget) workers.push({
    // Test-only access to the real exported class and binding; never a route in the shipped Worker.
    name: "wake-budget-probe",
    modules: true,
    compatibilityDate: "2026-10-01",
    durableObjects: { WAKE_BUDGET: { className: "WakeBudget", scriptName: "apc-pulse", useSQLite: true } },
    script: `export default { async fetch(request, env) {
      const { now, count, scope, host, args, method } = await request.json();
      const budget = env.WAKE_BUDGET.get(env.WAKE_BUDGET.idFromName("global"));
      let granted = 0;
      // Deliberately pass an obsolete caller timestamp: the real class must ignore it and use its own clock.
      // With a scope, the MCP Events counters (TIN-1083): never Grok's.
      // With args, exactly those arguments over RPC (malformed ones must be refused).
      // With a method, that name over RPC: a missing method throws, which grants nothing.
      for (let i = 0; i < count; i++) {
        if (method) {
          try { if (await budget[method](...(args ?? []))) granted++; } catch {}
        } else if (await (args ? budget.take(...args) : scope ? budget.take(scope, host) : budget.take(now))) granted++;
      }
      return Response.json({ granted });
    } };`,
  });
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [internet, ...workers] }));
  const runtime = {
    send: (url, init) => mf.dispatchFetch(url, init),
    stop: () => mf.dispose(),
    takeWakeSlots: async (now, count, scope, host, args, method) => {
      const probe = await mf.getWorker("wake-budget-probe");
      return (await probe.fetch("https://probe.test", { method: "POST", body: JSON.stringify({ now, count, scope, host, args, method }), signal: AbortSignal.timeout(20_000) })).json();
    },
  };
  try {
    await mf.ready;
  } catch (error) {
    await runtime.stop().catch(() => {});
    throw error;
  }
  return runtime;
}

#!/usr/bin/env node
/**
 * The package root keeps its runtime requirements (TIN-1085): `@tineira/apc-server` (built dist) must start in workerd
 * on an old compatibility date with no `nodejs_compat`, because Events (node:crypto, node:buffer) lives on the
 * `@tineira/apc-server/events` subpath. A second Worker, with `nodejs_compat`, loads the subpath.
 * Needs `node scripts/build-packages.mjs` first (pnpm build does it).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "packages/server/dist");
for (const f of ["index.js", "events-entry.js"]) if (!existsSync(join(dist, f))) throw new Error(`packages/server/dist/${f} is missing: run node scripts/build-packages.mjs`);
const wranglerPath = createRequire(join(root, "apps/demo/package.json")).resolve("wrangler");
const fromWrangler = createRequire(wranglerPath);
const esbuild = await import(pathToFileURL(fromWrangler.resolve("esbuild")).href);
const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(fromWrangler.resolve("miniflare")).href);

const tmp = mkdtempSync(join(tmpdir(), "apc-server-entry-"));
// `import * as` and Object.keys keep every export of the entry: nothing is tree-shaken away.
const sources = {
  root: `import * as apc from "@tineira/apc-server";
export default { fetch() { const names = Object.keys(apc); return new Response(typeof apc.registerApcTools + ":" + names.length); } };`,
  events: `import * as ev from "@tineira/apc-server/events";
export default { fetch() { return new Response(typeof ev.registerApcEvents + ":" + typeof ev.EventsEngine); } };`,
};
async function bundle(name) {
  const entry = join(tmp, `${name}.entry.js`);
  const outfile = join(tmp, `${name}.js`);
  writeFileSync(entry, sources[name]);
  await esbuild.build({
    entryPoints: [entry], outfile, bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], conditions: ["import", "workerd"],
    external: ["node:*"], treeShaking: false, logLevel: "silent",
    alias: { "@tineira/apc-server": join(dist, "index.js"), "@tineira/apc-server/events": join(dist, "events-entry.js") },
  });
  return outfile;
}
let mf;
try {
  const rootJs = await bundle("root");
  const eventsJs = await bundle("events");
  mf = new Miniflare(convertV4MiniflareOptions({
    workers: [
      { name: "root", modules: true, scriptPath: rootJs, modulesRoot: tmp, compatibilityDate: "2025-05-01", compatibilityFlags: [] },
      { name: "events", modules: true, scriptPath: eventsJs, modulesRoot: tmp, compatibilityDate: "2025-05-01", compatibilityFlags: ["nodejs_compat"] },
    ],
  }));
  const a = await (await mf.getWorker("root")).fetch("http://x/");
  assert.equal(a.status, 200, `the package root starts without nodejs_compat (compatibility date 2025-05-01): ${(await a.clone().text()).slice(0, 200)}`);
  assert.match(await a.text(), /^function:\d+$/);
  const b = await (await mf.getWorker("events")).fetch("http://x/");
  assert.equal(b.status, 200, "the Events subpath loads with nodejs_compat");
  assert.equal(await b.text(), "function:function");
  console.log("@tineira/apc-server in workerd: passed (root without nodejs_compat, /events with it)");
} finally {
  await mf?.dispose();
  rmSync(tmp, { recursive: true, force: true });
}

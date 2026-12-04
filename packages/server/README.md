# @tineira/apc-server

Agent Pointed Context (APC) for an app's server: the two core MCP tools (`get_current_view`, `wait_for_focus`), the `attention` and `then` keys every tool result carries, presence events, revoke from the app, `apc.json`, the Direct profile's grants, Dock consent and `apc_link`. Runs wherever there is `fetch` and Web Crypto (Cloudflare Workers, Node 20+, Deno, Bun). Docs: https://apc.tineira.com/docs

## Install

```sh
npm i @tineira/apc-server @modelcontextprotocol/sdk zod
```

Its minor version is the standard's: 0.N.x ships APC 0.N (`APC_STANDARD_VERSION`), and a patch never changes the contract. Install the `@tineira/apc-*` packages at the same version. `@modelcontextprotocol/sdk` (^1.32.1) and `zod` (^4) are peer dependencies; `@tineira/apc-protocol` comes with it.

The `@tineira/apc-*` packages are ESM only: an `import` export, no `require` condition and no `require` build, so `require("@tineira/apc-server")` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. From CommonJS, load them with `await import("@tineira/apc-server")`. A CommonJS test runner needs the same: Jest in its default mode cannot load them, so run it with `NODE_OPTIONS=--experimental-vm-modules` and an ESM config, or let its transform handle them (`transformIgnorePatterns: ["node_modules/(?!@tineira/)"]`); Vitest and `node --test` load them as they are.

## Example

Register the two APC tools next to your own, and attach the envelope to every result while a pin is unread:

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { APC_INSTRUCTIONS, attachAttention, attentionFor, isUnread, registerApcTools } from "@tineira/apc-server";

const server = new McpServer({ name: "my-app", version: "1.0.0" }, { instructions: APC_INSTRUCTIONS });

registerApcTools(server, {
  readView: async () => myViewTrimmedTo(grant), // identifiers only, cut to the caller's access
  readFocus: async () => myPinFor(grant), // { kind, id, part, params, next, next_args, ... }
  focusUnread: async () => isUnread(await myPinRow(grant)),
  markSeen: async (pinnedAt) => stampSeen(grant, pinnedAt), // that exact pin, once the answer is final
  waitSlot: waits.for(grant), // one wait per grant: const waits = new MemoryWaitSlots() where requests share a process
  waitPresence: { grantId: grant, publish: (event) => toPage({ type: "presence", event }) }, // a wait's open and closed (APC 0.11), only from an AtomicWaitSlot such as MemoryWaitSlots
  signal: request.signal, // a client that hangs up ends its wait
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});

// in your tool wrapper, after each tool runs:
if (isUnread(row) && focus) result = attachAttention(result, attentionFor(focus));
```

Serve your `apc.json` (every APC app does, at `/.well-known/apc.json` on its own origin):

```ts
import { apcJsonResponse, apcManifest } from "@tineira/apc-server";

app.get("/.well-known/apc.json", (c) =>
  apcJsonResponse(apcManifest({ name: "My app", origin: new URL(c.req.url).origin, profiles: ["direct"], connect: "/connect" })),
);
```

Build it once, when the app starts: `apcManifest` throws on a declaration readers would refuse, an `mcpPath` that does not start and end with `/` included (a grant URL shared by every grant, `/mcp`, is declared as `mcpPath: "/mcp/"` and, since 0.11, the exact endpoint `{ path: "/mcp", profiles: ["direct"] }`).

## Revoke

A revoked grant answers every request with `revokedResponse(host, revokedAt)`: the `RevokedAnswer` with 403, for a secret URL. With a bearer token, `revokedResponse(host, revokedAt, { bearer: true })`: 401 with `WWW-Authenticate: Bearer error="invalid_token"`. A token the app does not know is `unknownBearerResponse()`, a plain 401 with no `RevokedAnswer` (a secret URL's unknown grant is a 404); a request with no token at all is `unknownBearerResponse({ missing: true })`, with the bare `Bearer` challenge. A call already running when its grant is revoked ends with `revokedToolResult(host, revokedAt)`.

## Dock helpers (APC 0.10)

For an app on the Dock profile, the helpers that carry pairing and grant security. They fail closed.

- **`parseDockDrop(body, { hubs, localDevHubs })`** checks a drop's `hub` against your constant allowlist of bare `https:` origins (M1). It also checks the agent and ticket. It answers `{ ok, hub, agent, ticket }`, or `hub_not_allowed` / `invalid_drop`. Call it **on the drop and again on the Allow**. Send hub requests to the `hub` it returns, never to the raw string.
- **`pairWithHub` / `confirmWithHub`** call the hub with these guarantees:
  - they send only to the hub's parsed origin (`https:`, or `http:` on a loopback host);
  - they never follow a redirect;
  - one deadline of at most 10 s covers the headers and the body;
  - they read at most 8 KiB, with a strict `content-length` rule.

  Anything else is `hub_not_allowed`, `hub_unreachable`, `hub_refused` or `hub_ignores_pairing_code`.
- **`handleDockGiveBack(request, { origin, endGrantBySecretHash })`** serves `POST /apc/revoke` (M7). It answers the same 200 to any input, reads at most 4 KiB within 5 s, and never logs the URL. Your `endGrantBySecretHash(hash)` ends the grant unless it is revoked or ended. It must return normally for an unknown grant, and must never create state for an unknown tenant.
- **`dockGrantGate(state, message, { host })`** answers a JSON-RPC message by the grant's state before your MCP transport sees it: 404, `RevokedAnswer`, 202, the `pairing` / `idle` tool error, an idle shape, -32000, or `{ serve: true, commits }`. `dockGrantToolResult(state, tool)` gives the same answers inside a tool handler. **Return those answers as is, before your wrapper code**: no activity stamp, presence event, `attention`, `then` or `apc_link`. The `attach*` helpers don't check for them, so gate first and skip the wrapper.
- **`toolError` fills `structuredContent`** with `{ error, message }`. MCP SDK clients check `structuredContent` against a tool's `outputSchema` even on errors. So a tool that declares an `outputSchema` must admit that shape, or the client rejects the error. With a JSON Schema, use `{ type: "object", anyOf: [yours, { type: "object", properties: { error: { type: "string" }, message: { type: "string" } }, required: ["error", "message"] }] }` (MCP needs `type: "object"` at the root; leave extra keys allowed). With a raw zod shape, make its fields optional and add optional `error` and `message`. The same goes for the core tools' idle shapes.
- **The derived-secret recipe** (optional): `deriveDockSecret(key, appTag, grantId, salt)`, `newDockSalt()` and `dockSecretHash(secret)`. Store only the hash and the salt.

Then check it with [`@tineira/apc-conformance`](https://www.npmjs.com/package/@tineira/apc-conformance): `npx @tineira/apc-conformance https://your.app`.

## MCP Events (experimental)

Experimental, and off unless a host wires it. Import it from the subpath `@tineira/apc-server/events`, not the package root, which stays free of `node:` imports and keeps running wherever there are `fetch` and Web Crypto. Events signs synchronously with `node:crypto`, so it needs that module: on Cloudflare Workers that is the `nodejs_compat` flag (on by default from compatibility date 2026-08-04), plus `enable_request_signal` where the compatibility date requires it. `registerApcEvents` adds `apc.pin` to a Direct grant's MCP server. Register before connecting the web-standard transport and only when the host enables Events and supplies pinned callback shapes, open callbacks, or both. Every callback is HTTPS on the default port, with no userinfo, query or fragment, on a DNS name (never an IP), at most 2048 characters; anything else answers -32602. With `openCallbacks: { egress: "public-only", refuse }` (1.4.2, TIN-1369) a callback outside the shapes passes too when its name looks public: two labels or more, and not a local or reserved top level (`localhost`, `local`, `localdomain`, `internal`, `test`, `example`, `invalid`, `arpa`, `onion`, `alt`, `lan`, `home`, `corp`, `intranet`, `private`, `svc`, `cluster`), a host in `refuse` or one of its subdomains, nor a shape's own hostname off its shape. **The check is on the name only and never resolves it**, so a public name can still point at a private address (`127.0.0.1.nip.io`, an internal service under your own domain): `egress: "public-only"` states that your outbound `fetch` cannot reach private or internal addresses whatever a name resolves to, as on Cloudflare Workers; on Node with private-network reach, put such a policy in front of `fetch` first or leave open callbacks off. `refuse` matches names only: list your own names and other services there as plain hostnames (no scheme, port, wildcard or final dot) and guard your endpoints at ingress too. The configuration is checked and copied when you register: a bad `refuse` entry, a missing `egress`, or (with open callbacks) a shape whose hostname is not lowercase ASCII or is refused throws. Every budget call says which kind it is: `takeSlot({ kind: "verification", principal, host, known })` and `EventsHost.takeSlot("events", { known })`, where `known` is false for an open callback, so keep a separate, smaller global budget for those and they never use up the shapes' one. The local per-grant and shared day budgets still count both kinds together, and one notice goes to a grant's subscriptions one after another, so a slow slot or callback of an open one can delay a pinned one after it. An open callback's failed verification answers one reason (`challenge_failed`), so it cannot be used to learn how an arbitrary URL answers. `events/unsubscribe` removes a stored row whatever the current policy, and a row whose callback the policy no longer accepts stops counting toward the three per grant. Make one `EventsInflight` per Durable Object and pass it to every `kvEventsStore(kv, inflight)`: the subscribe in flight and the aborts live there, so a store built per request still shares them. The host checks the authenticating grant, passes the HTTP request's signal, and reserves verification slots. On grant end or secret rotation, purge its rows synchronously. On sandbox expiry, abort outstanding subscriptions with `abortApcEventSubscribes` before clearing storage. `EventsEngine` delivers the notices: call `demand` on a pin, `deliverDue` from the alarm (with `nextDue()` in its time), `purge` when a grant ends and `stopAll(true)` on expiry; construct it with the pinned `shapes` (and the same `openCallbacks`, if any) and a required `sharedScope` such as `events:<sandbox>` (every grant of the object also counts there, 200 a day), and its host supplies `holds`, `live`, `covered`, `deferred` and a global `takeSlot("events", { known })` kept apart from any Wake on pin budget. The engine reads the subscription before it asks for that slot, so it asks for none when the row is gone or its callback no longer passes. `liveEventSubscriptions` returns the owner page's shape only (host, status, times), never the signing bytes or the URL.

Source, the worked examples (Pulse and Signals) and the changelog: https://github.com/tineira/agent-pointed-context. MIT.

/**
 * A fixture MCP Events receiver for scripts/pulse-events-workerd.mjs (TIN-1084): the callback a subscriber such as
 * ChatGPT would host, at https://receiver.test/hook/<32 hex> in workerd only. Every POST must carry a valid Standard
 * Webhooks signature under the subscriber's secret (the `standardwebhooks` reference library, bundled in); a
 * verification echoes its challenge, an event is recorded. GET /log returns what came, for the script to read back.
 * Never a route of a shipped Worker.
 */
import { Webhook } from "standardwebhooks";

const received = [];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/log") return Response.json(received);
    if (request.method !== "POST" || !/^\/hook\/[0-9a-f]{32}$/.test(url.pathname)) return new Response("not found", { status: 404 });
    const text = await request.text();
    const headers = Object.fromEntries(request.headers);
    let body;
    try {
      body = new Webhook(env.WHSEC).verify(text, headers);
    } catch {
      received.push({ path: url.pathname, signed: false });
      return new Response("bad signature", { status: 401 });
    }
    received.push({
      path: url.pathname,
      signed: true,
      type: body.type ?? "event",
      subscription: headers["x-mcp-subscription-id"] ?? null,
      webhook_id: headers["webhook-id"] ?? null,
      body,
    });
    if (body.type === "verification") return Response.json({ challenge: body.challenge });
    return new Response(null, { status: 204 });
  },
};

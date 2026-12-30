import { ResourceArbiter } from "./arbiter";
import { QuotaGate } from "./quota";
import type { AcquireRequest, HeartbeatRequest, ReleaseRequest } from "./protocol";

export { ResourceArbiter, QuotaGate };

/**
 * The Worker is a thin router and nothing else. It holds no state, makes no
 * decision about who gets a resource, and is free to run in every colo at once
 * — all ordering lives in the Durable Object it forwards to.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    },
  });

async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    return {} as T;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);

    if (request.method === "OPTIONS") return json({});

    // ---------------------------------------------------- /v1/resources/:name/*
    if (parts[0] === "v1" && parts[1] === "resources" && parts[2]) {
      const resource = decodeURIComponent(parts[2]);
      const action = parts[3] ?? "status";
      const arbiter = env.ARBITER.getByName(resource);

      switch (`${request.method} ${action}`) {
        case "POST acquire": {
          const body = await readJson<AcquireRequest>(request);
          if (!body.agent) return json({ error: "agent is required" }, 400);
          return json(await arbiter.acquire(body));
        }
        case "POST heartbeat": {
          const body = await readJson<HeartbeatRequest>(request);
          if (!body.leaseId || typeof body.fence !== "number") {
            return json({ error: "leaseId and fence are required" }, 400);
          }
          const result = await arbiter.heartbeat(body);
          // A rejected heartbeat is a real condition the caller must handle,
          // not a transport error, so it is 409 rather than 200-with-a-flag.
          return json(result, result.ok ? 200 : 409);
        }
        case "POST release": {
          const body = await readJson<ReleaseRequest>(request);
          if (!body.leaseId || typeof body.fence !== "number") {
            return json({ error: "leaseId and fence are required" }, 400);
          }
          const result = await arbiter.release(body);
          return json(result, result.ok ? 200 : 409);
        }
        case "POST drain":
          return json(await arbiter.drain());
        case "GET status":
          return json(await arbiter.status());
        case "GET validate": {
          const fence = Number(url.searchParams.get("fence"));
          if (!Number.isFinite(fence)) return json({ error: "fence is required" }, 400);
          const result = await arbiter.validate(fence);
          return json(result, result.valid ? 200 : 409);
        }
        case "GET stream":
          return arbiter.fetch(request);
        default:
          return json({ error: `no route for ${request.method} ${action}` }, 404);
      }
    }

    // -------------------------------------------------------- /v1/quota/:provider
    if (parts[0] === "v1" && parts[1] === "quota" && parts[2]) {
      const gate = env.QUOTA.getByName(decodeURIComponent(parts[2]));
      const action = parts[3] ?? "check";

      if (request.method === "GET" && action === "check") {
        return json(await gate.check());
      }
      if (request.method === "GET" && action === "history") {
        return json(await gate.history());
      }
      if (request.method === "POST" && action === "report") {
        const body = await readJson<{ agent?: string; signal?: string; detail?: string }>(request);
        const signal = body.signal;
        if (signal !== "ok" && signal !== "throttled" && signal !== "exhausted") {
          return json({ error: "signal must be ok | throttled | exhausted" }, 400);
        }
        return json(await gate.report(body.agent ?? "unknown", signal, body.detail ?? ""));
      }
      if (request.method === "POST" && action === "take") {
        const body = await readJson<{ agent?: string; cost?: number }>(request);
        const result = await gate.take(body.agent ?? "unknown", body.cost ?? 1);
        // 429 so an ordinary HTTP client backs off without special-casing us.
        return json(result, result.ok ? 200 : 429);
      }
      if (request.method === "GET" && action === "budget") {
        return json(await gate.budget());
      }
      if (request.method === "POST" && action === "configure") {
        const body = await readJson<{ ratePerMin?: number; burst?: number }>(request);
        if (typeof body.ratePerMin !== "number" || body.ratePerMin <= 0) {
          return json({ error: "ratePerMin must be a positive number" }, 400);
        }
        return json(await gate.configure(body.ratePerMin, body.burst));
      }
      if (request.method === "POST" && action === "reset") {
        return json(await gate.reset());
      }
      return json({ error: `no route for ${request.method} ${action}` }, 404);
    }

    if (url.pathname === "/healthz") return json({ ok: true, service: "lockstep" });

    // Everything else is the dashboard, served from ./public by the assets
    // binding configured in wrangler.jsonc.
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;

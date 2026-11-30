// The hub's HTTP API. Everything except /healthz needs the bearer token.
//
//   GET  /healthz     "ok" — liveness only, safe to expose to a monitor
//   GET  /v1/status   last probe result per bulb, plus the recent command log
//   GET  /v1/lights   read every bulb now
//   POST /v1/lights   { pilot, bulbs?: [id], group?: id } → per-bulb results
//
// v2 (docs/v2-contract.md), when a controller is configured:
//   GET  /v2/devices            every device with its last known state
//   GET  /v2/devices/:id        read one device now
//   POST /v2/devices/:id        apply a partial state, e.g. { "power": false } or { "temp": 24 }
//   POST /v2/scenes/:name       enter | leave
//   GET  /v2/ir                 learned AC IR codes;  POST /v2/ir/learn { key }  POST /v2/ir/send { key }
//   POST /v2/alexa              Alexa Smart Home directive (from the room-alexa Lambda)
//   /v1/schedules, /v1/push-tokens, /v1/scene-state, /health   scheduler (src/scheduler.mjs)
//
// A light command returns 200 even when some bulbs failed: the body says which.
// The phone only asks for the bulbs it could not confirm itself.

import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { cleanPilot } from "./wiz.mjs";

const MAX_BODY = 16 * 1024;
const LOG_SIZE = 100;

export function createHub({
  token,
  devices,
  wiz,
  probeIntervalMs = 60_000,
  log = console.log,
  controller = null,
  scheduler = null,
  alexa = null,
  ir = null,
  store = null,
  extraTokens = {},
  tickMs = 1000,
}) {
  if (!token || token.length < 24) throw new Error("ROOM_HUB_TOKEN must be at least 24 characters");
  for (const [name, value] of Object.entries(extraTokens))
    if (value && value.length < 24) throw new Error(`${name} token must be at least 24 characters`);
  const bulbs = devices.bulbs ?? [];
  if (!bulbs.length) throw new Error("devices.json lists no bulbs");

  const health = new Map(bulbs.map((bulb) => [bulb.id, { reachable: null, lastSeen: null, reading: null }]));
  const recent = [];
  const startedAt = new Date().toISOString();
  // The main token may call everything; each extra token only its own area.
  const tokens = [
    { scope: "all", expected: Buffer.from(`Bearer ${token}`) },
    ...Object.entries(extraTokens)
      .filter(([, value]) => value)
      .map(([scope, value]) => ({ scope, expected: Buffer.from(`Bearer ${value}`) })),
  ];

  function scopeOf(request) {
    const given = Buffer.from(request.headers.authorization ?? "");
    return tokens.find(({ expected }) => given.length === expected.length && timingSafeEqual(given, expected))?.scope ?? null;
  }

  function note(reading, bulb) {
    const entry = health.get(bulb.id);
    if (reading) Object.assign(entry, { reachable: true, lastSeen: new Date().toISOString(), reading });
    else entry.reachable = false;
  }

  async function readAll() {
    const readings = await Promise.all(
      bulbs.map((bulb) => wiz.read(bulb, 1500).then((reading) => (note(reading, bulb), reading), () => (note(null, bulb), null))),
    );
    return Object.fromEntries(bulbs.map((bulb, i) => [bulb.id, readings[i]]));
  }

  function pick({ bulbs: ids, group }) {
    if (Array.isArray(ids) && ids.length) {
      const unknown = ids.filter((id) => !bulbs.some((bulb) => bulb.id === id));
      if (unknown.length) throw new Error(`Unknown bulb: ${unknown.join(", ")}`);
      return bulbs.filter((bulb) => ids.includes(bulb.id));
    }
    if (group) {
      const chosen = bulbs.filter((bulb) => bulb.group === group);
      if (!chosen.length) throw new Error(`Unknown group: ${group}`);
      return chosen;
    }
    return bulbs;
  }

  async function applyLights(body, source) {
    const pilot = cleanPilot(body.pilot);
    const chosen = pick(body);
    const began = Date.now();
    const results = await Promise.all(chosen.map((bulb) => wiz.apply(bulb, pilot)));
    for (const [i, result] of results.entries()) note(result.actual, chosen[i]);
    const ok = results.every((result) => result.confirmed);
    const entry = {
      at: new Date(began).toISOString(),
      source,
      pilot,
      ok,
      ms: Date.now() - began,
      failed: results.filter((result) => !result.confirmed).map((result) => result.id),
    };
    recent.unshift(entry);
    recent.length = Math.min(recent.length, LOG_SIZE);
    log(`lights ${JSON.stringify(entry)}`);
    return { ok, results };
  }

  function send(response, status, body) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    response.writeHead(status, {
      "content-type": typeof body === "string" ? "text/plain" : "application/json",
      "cache-control": "no-store",
    });
    response.end(text);
  }

  function readBody(request) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      request.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          reject(new Error("Request body too large"));
          request.destroy();
        } else chunks.push(chunk);
      });
      request.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new Error("Body must be JSON"));
        }
      });
      request.on("error", reject);
    });
  }

  const SCHEDULER_PATHS = /^\/(health|v1\/(schedules|push-tokens|scene-state)(\/.*)?)$/;

  function allowed(scope, path) {
    if (scope === "all") return true;
    if (scope === "scheduler") return SCHEDULER_PATHS.test(path);
    if (scope === "alexa") return path === "/v2/alexa";
    if (scope === "agent") return SCHEDULER_PATHS.test(path) || /^\/v2\/(devices(\/[^/]+)?|scenes\/(enter|leave))$/.test(path);
    return false;
  }

  async function routeV2(method, path, request, response, source) {
    const devicePath = path.match(/^\/v2\/devices\/([^/]+)$/);
    if (method === "GET" && path === "/v2/devices") {
      const items = await Promise.all(controller.list().map(async (d) => ({ ...d, ...(await controller.read(d.id, { fresh: false })) })));
      return send(response, 200, { devices: items });
    }
    if (devicePath && method === "GET") return send(response, 200, await controller.read(decodeURIComponent(devicePath[1])));
    if (devicePath && method === "POST") {
      const result = await controller.apply(decodeURIComponent(devicePath[1]), await readBody(request), { source });
      return send(response, 200, result);
    }
    const scenePath = path.match(/^\/v2\/scenes\/(enter|leave)$/);
    if (scenePath && method === "POST") return send(response, 200, await controller.scene(scenePath[1], { source }));
    if (method === "GET" && path === "/v2/ir") return send(response, 200, { codes: store?.irKeys() ?? [] });
    if (method === "POST" && path === "/v2/ir/learn") {
      if (!ir) return send(response, 503, { error: "IR blaster not configured" });
      const { key, timeoutMs = 20_000 } = await readBody(request);
      if (typeof key !== "string" || !/^(off|[a-z]+-\d{2}-[a-z]+)$/.test(key)) throw new Error("key must be 'off' or '<mode>-<temp>-<wind>', e.g. cool-24-auto");
      const code = await ir.irLearn({ timeoutMs: Math.min(Number(timeoutMs) || 20_000, 60_000) });
      store.saveIrCode(key, code);
      log(`ir learned ${key}`);
      return send(response, 200, { ok: true, key });
    }
    if (method === "POST" && path === "/v2/ir/send") {
      const { key } = await readBody(request);
      const code = store?.irCode(key);
      if (!ir || !code) return send(response, 404, { error: `No learned code for ${key}` });
      await ir.irSend(code);
      return send(response, 200, { ok: true, key });
    }
    return send(response, 404, { error: "Not found" });
  }

  const server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://hub").pathname;
    try {
      if (request.method === "GET" && path === "/healthz") return send(response, 200, "ok");
      const scope = scopeOf(request);
      if (!scope || !allowed(scope, path)) return send(response, 401, { error: "Unauthorized" });
      const source = String(request.headers["x-room-source"] ?? scope).slice(0, 40);

      if (alexa && request.method === "POST" && path === "/v2/alexa") return send(response, 200, await alexa.handle(await readBody(request)));
      if (scheduler && SCHEDULER_PATHS.test(path)) {
        const handled = await scheduler.route(request.method, path, request, { send: (status, body) => send(response, status, body), readBody });
        if (handled) return;
      }
      if (controller && path.startsWith("/v2/")) return await routeV2(request.method, path, request, response, source);

      if (request.method === "GET" && path === "/v1/status")
        return send(response, 200, {
          startedAt,
          bulbs: bulbs.map((bulb) => ({ id: bulb.id, name: bulb.name, ip: bulb.ip, group: bulb.group, ...health.get(bulb.id) })),
          recent,
        });
      if (request.method === "GET" && path === "/v1/lights") return send(response, 200, { bulbs: await readAll() });
      if (request.method === "POST" && path === "/v1/lights") {
        const body = await readBody(request);
        return send(response, 200, await applyLights(body, String(request.headers["x-room-source"] ?? "unknown").slice(0, 40)));
      }
      return send(response, 404, { error: "Not found" });
    } catch (error) {
      const status = error.status ?? (error.code === "NO_SUCH_ENDPOINT" ? 404 : 400);
      return send(response, status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
  });

  let timer = null;
  let ticker = null;
  function startProbing() {
    const probe = () => {
      readAll().catch(() => {});
      controller?.probe().catch(() => {});
    };
    probe();
    timer = setInterval(probe, probeIntervalMs);
    timer.unref();
    if (scheduler) {
      ticker = setInterval(() => scheduler.tick().catch((error) => log(`scheduler tick failed: ${error.message}`)), tickMs);
      ticker.unref();
    }
  }

  return {
    server,
    startProbing,
    stop: () => {
      clearInterval(timer);
      clearInterval(ticker);
    },
  };
}

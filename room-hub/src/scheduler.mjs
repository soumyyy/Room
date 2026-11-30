// Schedules and reminders, moved here from the Eclipse room-scheduler (2026-11-30).
// Same HTTP API and schedule shapes, so the phone app only needs a new URL and token.
// The difference: actions execute through the controller on the LAN, so scheduled
// Enter/Leave now include the bulbs.

import { randomUUID } from "node:crypto";
import { nextOccurrence } from "./recurrence.mjs";

export const ACTIONS = {
  acOff: "AC off",
  acOn: "AC on",
  fanOff: "Fan off",
  fanOn: "Fan on",
  tubeOff: "Tube light off",
  tubeOn: "Tube light on",
  lightsOff: "Lights off",
  lightsOn: "Lights on",
  enter: "Enter Room",
  leave: "Leave Room",
  reminder: "Reminder",
};

const ACTION_TARGET = {
  acOff: ["ac", false],
  acOn: ["ac", true],
  fanOff: ["fan", false],
  fanOn: ["fan", true],
  tubeOff: ["tube", false],
  tubeOn: ["tube", true],
  lightsOff: ["group:all", false],
  lightsOn: ["group:all", true],
};

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const validRequestId = (id) => typeof id === "string" && id.length >= 8 && id.length <= 128;

export function createScheduler({ store, controller, notifier = { configured: false }, now = Date.now, graceMs = 300_000, retryDelayMs = 1000, log = () => {} }) {
  const db = store.db;
  let busy = false;
  let lastTick = null;

  const load = (id) => {
    const row = db.prepare("SELECT body FROM schedules WHERE id=?").get(id);
    return row ? JSON.parse(row.body) : null;
  };
  const save = (s) => db.prepare("UPDATE schedules SET body=? WHERE id=?").run(JSON.stringify(s), s.id);
  const insert = (s) => db.prepare("INSERT INTO schedules VALUES(?,?,?)").run(s.id, s.requestId, JSON.stringify(s));
  const byRequest = (requestId) => {
    const row = db.prepare("SELECT body FROM schedules WHERE requestId=?").get(requestId);
    return row ? JSON.parse(row.body) : null;
  };
  const all = () =>
    db
      .prepare("SELECT body FROM schedules ORDER BY rowid DESC")
      .all()
      .map((r) => JSON.parse(r.body));
  const list = () => {
    const rows = all();
    const open = (s) => ["scheduled", "running"].includes(s.status);
    return [...rows.filter(open), ...rows.filter((s) => !open(s)).slice(0, 100)];
  };

  // A crash mid-run leaves "running"; every action is an explicit state, so retrying is safe.
  for (const s of all())
    if (s.status === "running") {
      s.status = "scheduled";
      save(s);
    }

  async function withRetries(fn) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await fn();
        if (result?.ok === false) throw new Error(result.error || "device did not confirm");
        return result;
      } catch (error) {
        lastError = error;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
    throw lastError;
  }

  async function execute(s) {
    s.results ||= [];
    const source = `schedule:${s.id.slice(0, 8)}`;
    if (s.action === "enter" || s.action === "leave") {
      const outcome = await controller.scene(s.action, { source });
      s.results = outcome.results.map((r) =>
        r.status === "failed" ? { device: r.device, status: "failed", error: r.error } : { device: r.device, status: "command_sent", ...(r.status === "skipped" ? { detail: "Not on in the saved plan" } : {}) },
      );
    } else if (ACTION_TARGET[s.action]) {
      const [device, power] = ACTION_TARGET[s.action];
      if (!s.results.some((r) => r.device === device && r.status === "command_sent")) {
        s.results = s.results.filter((r) => r.device !== device);
        try {
          await withRetries(() => controller.apply(device, { power }, { source }));
          s.results.push({ device, status: "command_sent" });
        } catch (error) {
          s.results.push({ device, status: "failed", error: error.message });
        }
      }
    }
    const sent = s.results.filter((r) => r.status === "command_sent").length;
    const failed = s.results.length - sent;
    s.status = failed ? (sent ? "partial" : "failed") : "completed";
    s.finishedAt = new Date(now()).toISOString();
    save(s);
    log(`schedule ${s.action} ${s.status}`);
  }

  async function notify(s) {
    for (const p of db.prepare("SELECT * FROM push").all()) {
      db.prepare("INSERT OR IGNORE INTO notices(scheduleId, token) VALUES(?, ?)").run(s.id, p.token);
      const n = db.prepare("SELECT * FROM notices WHERE scheduleId=? AND token=?").get(s.id, p.token);
      if (n.sent || n.attempts >= 5) continue;
      db.prepare("UPDATE notices SET attempts=attempts+1 WHERE scheduleId=? AND token=?").run(s.id, p.token);
      try {
        await notifier.send(p, s);
        db.prepare("UPDATE notices SET sent=1 WHERE scheduleId=? AND token=?").run(s.id, p.token);
        s.notificationStatus = "sent";
      } catch {
        s.notificationStatus = "failed";
      }
      save(s);
    }
    if (!notifier.configured || !db.prepare("SELECT token FROM push LIMIT 1").get()) {
      s.notificationStatus = "unavailable";
      save(s);
    }
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const due = all()
        .filter((s) => s.status === "scheduled" && Date.parse(s.runAt) <= now())
        .sort((a, b) => a.runAt.localeCompare(b.runAt));
      for (const s of due) {
        if (now() - Date.parse(s.runAt) > graceMs) {
          s.status = "missed";
          s.finishedAt = new Date(now()).toISOString();
          save(s);
          continue;
        }
        s.status = "running";
        save(s);
        try {
          await execute(s);
        } catch (error) {
          s.status = "failed";
          s.results = [...(s.results || []), { device: "room", status: "failed", error: error.message }];
          save(s);
        }
      }
      // Create the next occurrence of a repeating schedule (also recovers after a crash).
      for (const previous of all().filter(
        (s) => s.recurrence && s.recurrence !== "none" && ["completed", "partial", "failed", "missed"].includes(s.status) && !s.nextId,
      )) {
        const requestId = `${previous.id}:next`;
        let next = byRequest(requestId);
        if (!next) {
          next = {
            id: randomUUID(),
            requestId,
            action: previous.action,
            title: previous.title,
            runAt: nextOccurrence(previous.runAt, previous.timeZone, previous.recurrence, now()),
            timeZone: previous.timeZone,
            recurrence: previous.recurrence,
            status: "scheduled",
            revision: 1,
            createdAt: new Date(now()).toISOString(),
            seriesId: previous.seriesId || previous.id,
            ...(previous.message ? { message: previous.message } : {}),
          };
          insert(next);
        }
        previous.nextId = next.id;
        save(previous);
      }
      for (const s of all().filter((s) => ["partial", "failed", "missed"].includes(s.status) || (s.action === "reminder" && s.status === "completed")))
        await notify(s);
      lastTick = new Date(now()).toISOString();
    } finally {
      busy = false;
    }
  }

  function checkRunAt(value) {
    const due = Date.parse(value);
    if (!Number.isFinite(due) || due <= now() || due > now() + 366 * 86_400_000) throw fail("runAt must be a future ISO date within one year");
    return due;
  }

  function create(b) {
    const requestId = b.requestId;
    if (!validRequestId(requestId)) throw fail("A stable requestId is required");
    const old = byRequest(requestId);
    if (old) return { status: 200, body: old };
    if (!Object.hasOwn(ACTIONS, b.action)) throw fail("Unsupported action");
    if (b.recurrence && !["none", "daily", "weekdays"].includes(b.recurrence)) throw fail("Unsupported recurrence");
    const due = checkRunAt(b.runAt);
    if (typeof b.timeZone !== "string") throw fail("timeZone is required");
    try {
      new Intl.DateTimeFormat("en", { timeZone: b.timeZone }).format();
    } catch {
      throw fail("Invalid timeZone");
    }
    if (b.message && (typeof b.message !== "string" || b.message.length > 300)) throw fail("Reminder message is too long");
    const s = {
      id: randomUUID(),
      requestId,
      action: b.action,
      title: ACTIONS[b.action],
      runAt: new Date(due).toISOString(),
      timeZone: b.timeZone,
      status: "scheduled",
      revision: 1,
      createdAt: new Date(now()).toISOString(),
      ...(b.recurrence && b.recurrence !== "none" ? { recurrence: b.recurrence } : {}),
      ...(b.message ? { message: b.message } : {}),
      ...(b.source ? { source: String(b.source).slice(0, 40) } : {}),
    };
    insert(s);
    return { status: 201, body: s };
  }

  /** Routes. Returns true when it handled the request. Auth is checked by the hub. */
  async function route(method, path, request, { send, readBody }) {
    if (method === "GET" && path === "/health") return send(200, { ok: true, lastTick, busy }), true;
    if (method === "GET" && path === "/v1/schedules")
      return send(200, { schedules: list(), capabilities: { cloudDevices: true, bulbs: true, pushConfigured: notifier.configured } }), true;
    if (method === "POST" && path === "/v1/schedules") {
      const b = await readBody(request);
      const { status, body } = create({ ...b, requestId: b.requestId || request.headers["idempotency-key"] });
      return send(status, body), true;
    }
    if (method === "POST" && /^\/v1\/schedules\/[^/]+\/retry$/.test(path)) {
      const original = load(path.split("/")[3]);
      if (!original) throw fail("Schedule not found", 404);
      const b = await readBody(request);
      if (!validRequestId(b.requestId)) throw fail("A stable requestId is required");
      const previous = byRequest(b.requestId);
      if (previous) return send(200, previous), true;
      if (!["partial", "failed"].includes(original.status)) throw fail("Only failed or partial actions can be retried", 409);
      const retry = {
        id: randomUUID(),
        requestId: b.requestId,
        title: original.title,
        action: original.action,
        runAt: new Date(now() + 1000).toISOString(),
        timeZone: original.timeZone,
        status: "scheduled",
        revision: 1,
        createdAt: new Date(now()).toISOString(),
        retryOf: original.id,
        results: (original.results || []).filter((r) => r.status === "command_sent"),
      };
      insert(retry);
      return send(201, retry), true;
    }
    if (method === "PATCH" && path.startsWith("/v1/schedules/")) {
      const s = load(path.split("/").pop());
      if (!s) throw fail("Schedule not found", 404);
      const b = await readBody(request);
      if (s.status !== "scheduled") throw fail("Only pending schedules can be edited", 409);
      if (b.revision !== s.revision) throw fail("Schedule changed; refresh before editing", 409);
      const due = checkRunAt(b.runAt);
      if (b.recurrence !== undefined && !["none", "daily", "weekdays"].includes(b.recurrence)) throw fail("Unsupported recurrence");
      if (b.recurrence !== undefined) s.recurrence = b.recurrence;
      s.runAt = new Date(due).toISOString();
      s.revision += 1;
      save(s);
      return send(200, s), true;
    }
    if (method === "DELETE" && path.startsWith("/v1/schedules/")) {
      const s = load(path.split("/").pop());
      if (!s) throw fail("Schedule not found", 404);
      if (s.status === "running") throw fail("Action is already running", 409);
      if (s.status !== "scheduled" && s.status !== "cancelled") throw fail("Action has already finished", 409);
      s.status = "cancelled";
      save(s);
      return send(200, s), true;
    }
    if (method === "PUT" && path === "/v1/push-tokens") {
      const b = await readBody(request);
      if (!/^[a-fA-F0-9]{64,200}$/.test(b.token) || !["sandbox", "production"].includes(b.environment)) throw fail("Invalid push registration");
      db.prepare("INSERT INTO push VALUES(?,?) ON CONFLICT(token) DO UPDATE SET environment=excluded.environment").run(b.token, b.environment);
      return send(200, { ok: true }), true;
    }
    if (method === "PUT" && path === "/v1/scene-state") {
      // The phone still reports its own restore plan. The hub now captures its own at Leave,
      // so this is kept for compatibility and as a record of what the phone last saw.
      const b = await readBody(request);
      const scene = store.get("scene", {});
      if (b.revision !== undefined && scene.revision !== undefined && b.revision !== scene.revision) throw fail("Scene state changed; refresh before updating", 409);
      scene.phone = { snapshot: b.snapshot ?? null, restore: b.restore ?? null, at: new Date(now()).toISOString() };
      scene.revision = (scene.revision ?? 0) + 1;
      store.set("scene", scene);
      return send(200, { revision: scene.revision }), true;
    }
    return false;
  }

  return { tick, list, create, route };
}

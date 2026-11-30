// End-to-end for the v2 device model: real HTTP server, real UDP fake bulbs,
// in-memory fakes for the Tuya switchboard, IR blaster and cloud.

import test from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { once } from "node:events";
import { createHub } from "../src/hub.mjs";
import { createWiz } from "../src/wiz.mjs";
import { createController } from "../src/controller.mjs";
import { createScheduler } from "../src/scheduler.mjs";
import { openStore } from "../src/store.mjs";

const TOKEN = "t".repeat(32);
const SCHED_TOKEN = "s".repeat(32);
const ALEXA_TOKEN = "a".repeat(32);
const AGENT_TOKEN = "g".repeat(32);

async function fakeBulb(initial = {}) {
  const socket = dgram.createSocket("udp4");
  const bulb = { state: false, dimming: 100, temp: 2700, ...initial };
  socket.on("message", (data, peer) => {
    const message = JSON.parse(data.toString());
    if (message.method === "setPilot") {
      const { temp, r, g, b, ...rest } = message.params;
      if (temp !== undefined) Object.assign(bulb, { temp, r: undefined, g: undefined, b: undefined });
      if (r !== undefined) Object.assign(bulb, { r, g, b, temp: undefined });
      Object.assign(bulb, rest);
    }
    if (message.method === "getPilot") socket.send(JSON.stringify({ method: "getPilot", result: bulb }), peer.port, peer.address);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  return { bulb, port: socket.address().port, close: () => socket.close() };
}

function fakeSwitchboard(initial = { 1: false, 2: false }) {
  const dps = { ...initial };
  return {
    dps,
    down: false,
    async status() {
      if (this.down) throw new Error("connect ETIMEDOUT");
      return { ...dps };
    },
    async set(change) {
      if (this.down) throw new Error("connect ETIMEDOUT");
      Object.assign(dps, change);
      return { ...dps };
    },
  };
}

function fakeIr() {
  return { sent: [], async irSend(code) { this.sent.push(code); }, async irLearn() { return "LEARNED=="; } };
}

function fakeCloud() {
  return {
    ac: [],
    switches: [],
    async acSend(state) { this.ac.push(state); },
    async switchRead() { return {}; },
    async switchSet(code, value) { this.switches.push([code, value]); },
  };
}

async function start({ bulbs: initialBulbs = [{}, {}], switchboardDps, now } = {}) {
  const fakes = await Promise.all(initialBulbs.map((b) => fakeBulb(b)));
  const devices = {
    bulbs: fakes.map((f, i) => ({ id: `b${i}`, name: `Bulb ${i}`, ip: "127.0.0.1", port: f.port, group: i % 2 ? "right" : "left" })),
    groups: [{ id: "left", name: "Left Lights" }, { id: "right", name: "Right Lights" }],
  };
  const store = openStore();
  const switchboard = fakeSwitchboard(switchboardDps);
  const ir = fakeIr();
  const cloud = fakeCloud();
  const wiz = createWiz({ budgetMs: 800, confirmTimeoutMs: 200 });
  const controller = createController({ devices, store, wiz, switchboard, ir, cloud, acGapMs: 0 });
  const scheduler = createScheduler({ store, controller, retryDelayMs: 0, ...(now ? { now } : {}) });
  const hub = createHub({
    token: TOKEN, devices, wiz, controller, scheduler, ir, store, log: () => {},
    extraTokens: { scheduler: SCHED_TOKEN, alexa: ALEXA_TOKEN, agent: AGENT_TOKEN },
  });
  hub.server.listen(0, "127.0.0.1");
  await once(hub.server, "listening");
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const call = (method, path, body, token = TOKEN) =>
    fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  return {
    call, fakes, switchboard, ir, cloud, store, scheduler, controller,
    close: () => { hub.server.close(); fakes.forEach((f) => f.close()); store.close(); },
  };
}

test("lists every device kind", async () => {
  const room = await start();
  const { status, body } = await room.call("GET", "/v2/devices");
  assert.equal(status, 200);
  const ids = body.devices.map((d) => d.id);
  for (const id of ["b0", "b1", "group:left", "group:right", "group:all", "tube", "fan", "ac", "scene:enter", "scene:leave"]) assert.ok(ids.includes(id), id);
  room.close();
});

test("lights: a group turns on at a brightness and reads back", async () => {
  const room = await start();
  const { body } = await room.call("POST", "/v2/devices/group:all", { brightness: 40 });
  assert.equal(body.ok, true);
  assert.equal(body.state.power, true);
  assert.equal(body.state.brightness, 40);
  assert.deepEqual(room.fakes.map((f) => [f.bulb.state, f.bulb.dimming]), [[true, 40], [true, 40]]);
  const out = await room.call("POST", "/v2/devices/b0", { brightness: 5 });
  assert.equal(out.status, 400);
  room.close();
});

test("switches go over the LAN, and fall back to the cloud when the LAN fails", async () => {
  const room = await start();
  let r = await room.call("POST", "/v2/devices/fan", { power: true });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.via, "lan");
  assert.equal(room.switchboard.dps[2], true);
  room.switchboard.down = true;
  r = await room.call("POST", "/v2/devices/tube", { power: true });
  assert.equal(r.body.via, "cloud");
  assert.deepEqual(room.cloud.switches, [["switch_1", true]]);
  room.close();
});

test("AC: learned IR code first, cloud only for states without a code", async () => {
  const room = await start();
  room.store.saveIrCode("cool-24-auto", "CODE24");
  let r = await room.call("POST", "/v2/devices/ac", { temp: 24 });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.via, "ir");
  assert.deepEqual(room.ir.sent, ["CODE24"]);
  assert.deepEqual(r.body.state, { power: true, mode: "cool", temp: 24, wind: "auto" });
  r = await room.call("POST", "/v2/devices/ac", { temp: 22 });
  assert.equal(r.body.via, "cloud");
  assert.equal(room.cloud.ac.at(-1).temp, 22);
  r = await room.call("POST", "/v2/devices/ac", { temp: 40 });
  assert.equal(r.status, 400);
  room.close();
});

test("IR learning stores a code under its state key", async () => {
  const room = await start();
  const r = await room.call("POST", "/v2/ir/learn", { key: "off" });
  assert.equal(r.body.ok, true);
  assert.deepEqual((await room.call("GET", "/v2/ir")).body.codes.map((c) => c.key), ["off"]);
  assert.equal((await room.call("POST", "/v2/ir/learn", { key: "bogus key" })).status, 400);
  room.close();
});

test("Leave captures the room and Enter restores exactly what was on", async () => {
  const room = await start({
    bulbs: [{ state: true, dimming: 35, temp: 3000 }, { state: false }],
    switchboardDps: { 1: false, 2: true },
  });
  room.store.set("ac", { power: true, mode: "cool", temp: 25, wind: "low" });

  let r = await room.call("POST", "/v2/scenes/leave");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual(room.fakes.map((f) => f.bulb.state), [false, false]);
  assert.deepEqual(room.switchboard.dps, { 1: false, 2: false });
  assert.equal(room.cloud.ac.at(-1).power, false);

  // A second Leave keeps the first plan.
  await room.call("POST", "/v2/scenes/leave");

  r = await room.call("POST", "/v2/scenes/enter");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual([room.fakes[0].bulb.state, room.fakes[0].bulb.dimming, room.fakes[0].bulb.temp], [true, 35, 3000]);
  assert.equal(room.fakes[1].bulb.state, false, "bulb that was off stays off");
  assert.deepEqual(room.switchboard.dps, { 1: false, 2: true }, "fan back on, tube stays off");
  assert.deepEqual(room.cloud.ac.at(-1), { power: true, mode: "cool", temp: 25, wind: "low" });
  room.close();
});

test("scheduler: a due action runs on the LAN, bulbs included", async () => {
  let clock = Date.now();
  const room = await start({ bulbs: [{ state: true }, { state: true }], now: () => clock });
  const runAt = new Date(clock + 60_000).toISOString();
  let r = await room.call("POST", "/v1/schedules", { requestId: "req-lights-off-1", action: "lightsOff", runAt, timeZone: "Asia/Kolkata" }, SCHED_TOKEN);
  assert.equal(r.status, 201);
  r = await room.call("POST", "/v1/schedules", { requestId: "req-lights-off-1", action: "lightsOff", runAt, timeZone: "Asia/Kolkata" }, SCHED_TOKEN);
  assert.equal(r.status, 200, "same requestId is idempotent");
  clock += 61_000;
  await room.scheduler.tick();
  const [s] = (await room.call("GET", "/v1/schedules", undefined, SCHED_TOKEN)).body.schedules;
  assert.equal(s.status, "completed", JSON.stringify(s));
  assert.deepEqual(room.fakes.map((f) => f.bulb.state), [false, false]);
  room.close();
});

test("tokens are scoped: scheduler and alexa tokens cannot drive devices", async () => {
  const room = await start();
  assert.equal((await room.call("POST", "/v2/devices/fan", { power: true }, SCHED_TOKEN)).status, 401);
  assert.equal((await room.call("POST", "/v2/devices/fan", { power: true }, ALEXA_TOKEN)).status, 401);
  assert.equal((await room.call("GET", "/v1/schedules", undefined, ALEXA_TOKEN)).status, 401);
  assert.equal((await room.call("GET", "/v1/schedules")).status, 200, "main token can do everything");
  assert.equal((await room.call("POST", "/v2/devices/fan", { power: true }, AGENT_TOKEN)).status, 200, "agent drives devices");
  assert.equal((await room.call("POST", "/v2/scenes/leave", {}, AGENT_TOKEN)).status, 200, "agent runs scenes");
  assert.equal((await room.call("POST", "/v2/ir/learn", { key: "off" }, AGENT_TOKEN)).status, 401, "agent cannot learn IR");
  assert.equal((await room.call("POST", "/v1/lights", { pilot: { state: true } })).body.ok, true, "v1 unchanged");
  room.close();
});

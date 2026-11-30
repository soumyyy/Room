// Entry point. Reads configuration from the environment (see .env.example)
// and devices.json, builds the drivers, then serves the API in hub.mjs.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHub } from "./hub.mjs";
import { createWiz } from "./wiz.mjs";
import { createTuyaDevice } from "./tuya-local.mjs";
import { createTuyaCloud } from "./tuya-cloud.mjs";
import { createController } from "./controller.mjs";
import { createScheduler } from "./scheduler.mjs";
import { createAPNs } from "./apns.mjs";
import { createAlexa, createLwaVerifier } from "./alexa.mjs";
import { openStore } from "./store.mjs";

const env = process.env;
const devicesPath = env.ROOM_HUB_DEVICES || new URL("../devices.json", import.meta.url);
const devices = JSON.parse(readFileSync(devicesPath, "utf8"));

const dbPath = env.ROOM_HUB_DB || `${env.HOME}/room/data/hub.sqlite`;
mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
const store = openStore(dbPath);

// Tuya local keys: { "<deviceId>": { localKey, ... } }, never in the repo.
const keysPath = env.ROOM_HUB_TUYA_KEYS || `${env.HOME}/room/config/tuya-keys.json`;
const keys = existsSync(keysPath) ? JSON.parse(readFileSync(keysPath, "utf8")) : {};
function lanDevice(entry) {
  const localKey = entry && keys[entry.id]?.localKey;
  return localKey ? createTuyaDevice({ id: entry.id, ip: entry.ip, localKey, version: entry.version }) : null;
}
const switchboard = lanDevice(devices.lan?.switchboard);
const ir = lanDevice(devices.lan?.ir);

const cloud = createTuyaCloud({
  clientId: env.ROOM_TUYA_CLIENT_ID,
  clientSecret: env.ROOM_TUYA_CLIENT_SECRET,
  baseUrl: env.ROOM_TUYA_API_BASE_URL,
  infraredId: env.ROOM_TUYA_INFRARED_ID,
  acRemoteId: env.ROOM_TUYA_AC_REMOTE_ID,
  nodeId: devices.node?.id,
});

const wiz = createWiz({ budgetMs: Number(env.ROOM_HUB_WIZ_BUDGET_MS || 3000) });
const controller = createController({ devices, store, wiz, switchboard, ir, cloud, log: console.log });
const scheduler = createScheduler({ store, controller, notifier: createAPNs(env), log: console.log });

const allowedUserIds = (env.ROOM_ALEXA_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
const alexa = env.ROOM_HUB_ALEXA_TOKEN
  ? createAlexa({ controller, verifyUser: createLwaVerifier({ allowedUserIds, log: console.log }), log: console.log })
  : null;

const hub = createHub({
  token: env.ROOM_HUB_TOKEN,
  devices,
  wiz,
  probeIntervalMs: Number(env.ROOM_HUB_PROBE_MS || 60_000),
  controller,
  scheduler,
  alexa,
  ir,
  store,
  extraTokens: { scheduler: env.ROOM_SCHEDULER_TOKEN, alexa: env.ROOM_HUB_ALEXA_TOKEN, agent: env.ROOM_HUB_AGENT_TOKEN },
});

const host = env.HOST || "0.0.0.0";
const port = Number(env.PORT || 8787);
hub.server.listen(port, host, () => {
  console.log(
    `Room hub listening on ${host}:${port}: ${devices.bulbs.length} bulbs, switchboard ${switchboard ? "LAN" : "-"}, ` +
      `IR ${ir ? "LAN" : "-"}, cloud ${cloud ? "fallback" : "-"}, alexa ${alexa ? `on (${allowedUserIds.length} user)` : "off"}`,
  );
  hub.startProbing();
});

for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    hub.stop();
    hub.server.close(() => {
      store.close();
      process.exit(0);
    });
  });

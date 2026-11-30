// Live check of src/tuya-local.mjs against real devices. Run on the hub host:
//   node scripts/tuya-probe.mjs <keys.json> <deviceId> <ip> <version> <action> [arg]
// actions: status | heartbeat | set-same (rewrite current values of DPs, comma list)
//          | learn-exit (enter learn mode, wait arg ms, exit) | wrong-key
// Keys are read from the file and never printed.

import { readFileSync } from "node:fs";
import { createTuyaDevice } from "../src/tuya-local.mjs";

const [keysPath, id, ip, version, action, arg] = process.argv.slice(2);
const entry = JSON.parse(readFileSync(keysPath, "utf8"))[id];
if (!entry) throw new Error(`no key for ${id}`);
const localKey = action === "wrong-key" ? "0123456789abcdef" : entry.localKey;
const verbose = process.env.TUYA_VERBOSE === "1";
const log = (m) => verbose && console.log("  ", m.dir, m.cmd, m.retcode ?? "", JSON.stringify(m.data ?? m.text ?? ""));
const dev = createTuyaDevice({ id, ip, localKey, version, log });

const time = async (label, fn) => {
  const began = Date.now();
  try {
    const value = await fn();
    console.log(label, "ok", `${Date.now() - began}ms`, JSON.stringify(value));
    return value;
  } catch (error) {
    console.log(label, "error", `${Date.now() - began}ms`, error.code, error.message);
  }
};

console.log(`${entry.name} (${entry.category}) v${version}`);
if (action === "status" || action === "wrong-key") await time("status", () => dev.status());
if (action === "heartbeat") await time("heartbeat", () => dev.heartbeat());
if (action === "set-same") {
  const before = await time("status", () => dev.status());
  if (before) {
    const dps = {};
    for (const dp of arg.split(",")) {
      if (typeof before[dp] !== "boolean") throw new Error(`dp ${dp} is not a boolean: refusing`);
      dps[dp] = before[dp];
    }
    const after = await time(`set ${JSON.stringify(dps)}`, () => dev.set(dps));
    await time("status", () => dev.status());
    if (after) console.log("unchanged:", Object.keys(dps).every((dp) => after[dp] === dps[dp]));
  }
}
if (action === "learn-exit") await time("irLearn", () => dev.irLearn({ timeoutMs: Number(arg ?? 3000) }));

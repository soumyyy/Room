// The device model. Every client (Alexa, Hermes, scheduler, later the phone) goes through here.
// See docs/v2-contract.md for descriptor, state and command shapes.
//
// Drivers are injected so tests can use fakes:
//   wiz         { apply(bulb, pilot), read(bulb, timeoutMs) }           src/wiz.mjs
//   switchboard { status() → dps, set(dps) → dps } | null               src/tuya-local.mjs (v3.5)
//   ir          { irSend(code) } | null                                  src/tuya-local.mjs (v3.3)
//   cloud       { acSend, switchRead, switchSet } | null                 src/tuya-cloud.mjs (fallback)

const AC_MODES = ["cool", "heat", "auto", "dry", "fan"];
const AC_WINDS = ["auto", "low", "mid", "high"];
const AC_DEFAULT = { power: false, mode: "cool", temp: 24, wind: "auto" };
const SWITCHES = [
  { id: "tube", name: "Tube Light", category: "LIGHT", cloudCode: "switch_1" },
  { id: "fan", name: "Fan", category: "FAN", cloudCode: "switch_2" },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => new Date().toISOString();

/** IR code key for an AC state. Every IR code carries the full state, so each combination is one code. */
export const acCodeKey = (state) => (state.power ? `${state.mode}-${state.temp}-${state.wind}` : "off");

export function pilotToLight(reading) {
  if (!reading) return null;
  const light = { power: reading.state, brightness: reading.dimming ?? 100, colorTemp: null, color: null };
  if (typeof reading.temp === "number" && reading.temp > 0) light.colorTemp = reading.temp;
  else if ([reading.r, reading.g, reading.b].every((v) => typeof v === "number")) light.color = { r: reading.r, g: reading.g, b: reading.b };
  return light;
}

function lightToPilot(patch, current) {
  const touchesLook = patch.brightness !== undefined || patch.colorTemp !== undefined || patch.color !== undefined;
  const power = patch.power ?? (touchesLook ? true : (current?.power ?? true));
  const pilot = { state: power };
  if (!power) return pilot;
  if (patch.brightness !== undefined) pilot.dimming = clampInt(patch.brightness, 10, 100, "brightness");
  if (patch.colorTemp !== undefined) pilot.temp = clampInt(patch.colorTemp, 2200, 6500, "colorTemp");
  else if (patch.color) for (const k of ["r", "g", "b"]) pilot[k] = clampInt(patch.color[k], 0, 255, `color.${k}`);
  return pilot;
}

function clampInt(value, min, max, name) {
  if (!Number.isFinite(value) || value < min || value > max) throw rangeError(`${name} must be between ${min} and ${max}`);
  return Math.round(value);
}

function rangeError(message) {
  return Object.assign(new Error(message), { code: "VALUE_OUT_OF_RANGE" });
}

export function createController({ devices, store, wiz, switchboard = null, ir = null, cloud = null, acGapMs = 1000, log = () => {} }) {
  const bulbs = devices.bulbs ?? [];
  const groups = devices.groups ?? [];
  const dps = devices.lan?.switchboard?.dps ?? { tube: "1", fan: "2" };

  // ---------- descriptors ----------
  const descriptors = [
    ...bulbs.map((b) => ({ id: b.id, kind: "light", name: b.name, group: b.group })),
    ...groups.map((g) => ({ id: `group:${g.id}`, kind: "light", name: g.name, members: bulbs.filter((b) => b.group === g.id).map((b) => b.id) })),
    { id: "group:all", kind: "light", name: "Room Lights", members: bulbs.map((b) => b.id) },
    ...SWITCHES.map(({ id, name, category }) => ({ id, kind: "switch", name, category })),
    { id: "ac", kind: "ac", name: "AC" },
    { id: "scene:enter", kind: "scene", name: "Enter Room" },
    { id: "scene:leave", kind: "scene", name: "Leave Room" },
  ];
  const byId = new Map(descriptors.map((d) => [d.id, d]));
  const bulbById = new Map(bulbs.map((b) => [b.id, b]));

  // ---------- cached readings ----------
  const cache = new Map(); // id → { reachable, state, updatedAt }
  function remember(id, reachable, state) {
    const entry = { id, reachable, state: state ?? cache.get(id)?.state ?? null, updatedAt: now() };
    cache.set(id, entry);
    return entry;
  }

  function descriptor(id) {
    const d = byId.get(id);
    if (!d) throw Object.assign(new Error(`Unknown device: ${id}`), { code: "NO_SUCH_ENDPOINT" });
    return d;
  }

  // ---------- lights ----------
  async function readBulb(id) {
    try {
      return remember(id, true, pilotToLight(await wiz.read(bulbById.get(id), 1500)));
    } catch {
      return remember(id, false);
    }
  }

  function groupState(members) {
    const entries = members.map((m) => cache.get(m));
    const reachable = entries.some((e) => e?.reachable);
    const on = entries.find((e) => e?.state?.power);
    const any = entries.find((e) => e?.state);
    const state = any ? { ...(on ?? any).state, power: Boolean(on) } : null;
    return { reachable, state };
  }

  async function applyBulbs(ids, patch, source) {
    const results = await Promise.all(
      ids.map(async (id) => {
        const pilot = lightToPilot(patch, cache.get(id)?.state);
        const result = await wiz.apply(bulbById.get(id), pilot);
        remember(id, Boolean(result.actual), pilotToLight(result.actual));
        return { device: id, status: result.confirmed ? "ok" : "failed", ...(result.confirmed ? {} : { error: result.error }) };
      }),
    );
    log(`lights ${source} ${JSON.stringify(patch)} → ${results.map((r) => `${r.device}:${r.status}`).join(" ")}`);
    return results;
  }

  // ---------- switchboard ----------
  async function readSwitches() {
    if (switchboard) {
      try {
        const status = await switchboard.status();
        for (const s of SWITCHES) remember(s.id, true, { power: Boolean(status[dps[s.id]]) });
        return;
      } catch (error) {
        log(`switchboard LAN read failed: ${error.message}`);
      }
    }
    if (cloud) {
      try {
        const status = await cloud.switchRead();
        for (const s of SWITCHES) remember(s.id, true, { power: Boolean(status[s.cloudCode]) });
        return;
      } catch (error) {
        log(`switchboard cloud read failed: ${error.message}`);
      }
    }
    for (const s of SWITCHES) remember(s.id, false);
  }

  async function setSwitch(id, power) {
    const errors = [];
    if (switchboard) {
      try {
        const reported = await switchboard.set({ [dps[id]]: power });
        if (reported && reported[dps[id]] !== undefined && reported[dps[id]] !== power) throw new Error("switchboard reports a different state");
        remember(id, true, { power });
        return { via: "lan" };
      } catch (error) {
        errors.push(`LAN: ${error.message}`);
      }
    }
    if (cloud) {
      try {
        await cloud.switchSet(SWITCHES.find((s) => s.id === id).cloudCode, power);
        remember(id, true, { power });
        return { via: "cloud" };
      } catch (error) {
        errors.push(error.message);
      }
    }
    remember(id, false);
    throw new Error(errors.join("; ") || "No switchboard driver configured");
  }

  // ---------- AC ----------
  let acQueue = Promise.resolve();
  let acLastSent = 0;
  const acState = () => ({ ...AC_DEFAULT, ...store.get("ac", {}) });

  function nextAcState(patch) {
    const current = acState();
    const next = { ...current };
    if (patch.mode !== undefined) {
      if (!AC_MODES.includes(patch.mode)) throw rangeError(`mode must be one of ${AC_MODES.join(", ")}`);
      next.mode = patch.mode;
    }
    if (patch.wind !== undefined) {
      if (!AC_WINDS.includes(patch.wind)) throw rangeError(`wind must be one of ${AC_WINDS.join(", ")}`);
      next.wind = patch.wind;
    }
    if (patch.temp !== undefined) next.temp = clampInt(patch.temp, 16, 30, "temp");
    const touchesSettings = ["mode", "wind", "temp"].some((k) => patch[k] !== undefined);
    next.power = patch.power ?? (touchesSettings ? true : current.power);
    return next;
  }

  async function sendAc(state) {
    const code = ir && store.irCode(acCodeKey(state));
    const errors = [];
    if (code) {
      try {
        await ir.irSend(code);
        return { via: "ir" };
      } catch (error) {
        errors.push(`IR: ${error.message}`);
      }
    } else if (ir) errors.push(`no learned IR code for ${acCodeKey(state)}`);
    if (cloud) {
      try {
        await cloud.acSend(state);
        return { via: "cloud" };
      } catch (error) {
        errors.push(error.message);
      }
    }
    throw new Error(errors.join("; ") || "No AC driver configured");
  }

  function applyAc(patch) {
    const run = acQueue.catch(() => {}).then(async () => {
      const next = nextAcState(patch);
      const wait = acLastSent + acGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        const { via } = await sendAc(next);
        acLastSent = Date.now();
        store.set("ac", next);
        remember("ac", true, next);
        return via;
      } catch (error) {
        acLastSent = Date.now();
        remember("ac", false, acState());
        throw error;
      }
    });
    acQueue = run;
    return run;
  }

  // ---------- public: read / apply ----------
  async function read(id, { fresh = true } = {}) {
    const d = descriptor(id);
    if (d.kind === "light") {
      const members = d.members ?? [id];
      if (fresh) await Promise.all(members.map(readBulb));
      if (!d.members) return cache.get(id);
      return { id, ...groupState(members), updatedAt: now() };
    }
    if (d.kind === "switch") {
      if (fresh || !cache.has(id)) await readSwitches();
      return cache.get(id);
    }
    if (d.kind === "ac") return { id, reachable: cache.get("ac")?.reachable ?? true, state: acState(), updatedAt: cache.get("ac")?.updatedAt ?? null };
    return { id, reachable: true, state: { away: Boolean(store.get("scene", {}).away) }, updatedAt: null };
  }

  async function apply(id, patch = {}, { source = "unknown" } = {}) {
    const d = descriptor(id);
    try {
      if (d.kind === "light") {
        const results = await applyBulbs(d.members ?? [id], patch, source);
        const failed = results.filter((r) => r.status !== "ok");
        const after = await read(id, { fresh: false });
        return failed.length
          ? { ok: false, state: after.state, results, error: failed.map((r) => `${r.device}: ${r.error}`).join("; ") }
          : { ok: true, state: after.state, results };
      }
      if (d.kind === "switch") {
        if (typeof patch.power !== "boolean") throw rangeError("power must be true or false");
        const { via } = await setSwitch(id, patch.power);
        log(`switch ${source} ${id}=${patch.power} via ${via}`);
        return { ok: true, state: { power: patch.power }, via };
      }
      if (d.kind === "ac") {
        const via = await applyAc(patch);
        log(`ac ${source} ${JSON.stringify(acState())} via ${via}`);
        return { ok: true, state: acState(), via };
      }
      return scene(id.slice("scene:".length), { source });
    } catch (error) {
      if (error.code === "VALUE_OUT_OF_RANGE" || error.code === "NO_SUCH_ENDPOINT") throw error;
      log(`${id} ${source} failed: ${error.message}`);
      return { ok: false, state: (await read(id, { fresh: false }).catch(() => null))?.state ?? null, error: error.message };
    }
  }

  // ---------- scenes ----------
  let sceneQueue = Promise.resolve();

  async function capture() {
    await Promise.all([...bulbs.map((b) => readBulb(b.id)), readSwitches()]);
    const plan = { lights: {}, switches: {}, ac: acState(), capturedAt: now() };
    for (const b of bulbs) {
      const entry = cache.get(b.id);
      if (entry?.reachable && entry.state) plan.lights[b.id] = entry.state;
    }
    for (const s of SWITCHES) {
      const entry = cache.get(s.id);
      if (entry?.reachable && entry.state) plan.switches[s.id] = entry.state.power;
    }
    return plan;
  }

  async function step(device, fn) {
    try {
      const result = await fn();
      if (result === "skip") return { device, status: "skipped" };
      if (result && result.ok === false) return { device, status: "failed", error: result.error };
      return { device, status: "ok" };
    } catch (error) {
      return { device, status: "failed", error: error.message };
    }
  }

  async function leave(source) {
    const scene = store.get("scene", {});
    if (!scene.away) {
      // A repeated Leave keeps the first plan: the room is already off.
      scene.restore = await capture();
      scene.away = true;
      scene.revision = (scene.revision ?? 0) + 1;
      store.set("scene", scene);
    }
    const results = await Promise.all([
      step("lights", () => apply("group:all", { power: false }, { source })),
      step("tube", () => apply("tube", { power: false }, { source })),
      step("fan", () => apply("fan", { power: false }, { source })),
      step("ac", () => apply("ac", { power: false }, { source })),
    ]);
    return { ok: results.every((r) => r.status !== "failed"), results, away: true };
  }

  async function enter(source) {
    const scene = store.get("scene", {});
    const plan = scene.away ? scene.restore : null;
    let results;
    if (!plan) {
      // No saved plan: the same default as the widget's Enter Room.
      results = await Promise.all([
        step("lights", () => apply("group:all", { power: true }, { source })),
        step("ac", () => apply("ac", { power: true }, { source })),
      ]);
    } else {
      const lightSteps = bulbs.map((b) =>
        step(b.id, () => {
          const saved = plan.lights[b.id];
          if (!saved?.power) return "skip";
          const { power, brightness, colorTemp, color } = saved;
          return apply(b.id, { power, brightness, ...(colorTemp ? { colorTemp } : color ? { color } : {}) }, { source });
        }),
      );
      const switchSteps = SWITCHES.map((s) => step(s.id, () => (plan.switches[s.id] ? apply(s.id, { power: true }, { source }) : "skip")));
      const acStep = step("ac", () => (plan.ac?.power ? apply("ac", { ...plan.ac, power: true }, { source }) : "skip"));
      results = await Promise.all([...lightSteps, ...switchSteps, acStep]);
    }
    const ok = results.every((r) => r.status !== "failed");
    if (ok) store.set("scene", { ...scene, away: false, restore: null, revision: (scene.revision ?? 0) + 1 });
    return { ok, results, away: !ok && Boolean(scene.away) };
  }

  function scene(name, { source = "unknown" } = {}) {
    if (name !== "enter" && name !== "leave") throw Object.assign(new Error(`Unknown scene: ${name}`), { code: "NO_SUCH_ENDPOINT" });
    const run = sceneQueue.catch(() => {}).then(async () => {
      const result = name === "leave" ? await leave(source) : await enter(source);
      log(`scene ${name} ${source} → ${result.results.map((r) => `${r.device}:${r.status}`).join(" ")}`);
      return result;
    });
    sceneQueue = run;
    return run;
  }

  async function probe() {
    await Promise.all([...bulbs.map((b) => readBulb(b.id)), readSwitches()]);
  }

  return {
    list: () => descriptors.map((d) => ({ ...d })),
    read,
    apply,
    scene,
    probe,
    acCodeKey,
    snapshot: () => Object.fromEntries([...cache.entries()]),
  };
}

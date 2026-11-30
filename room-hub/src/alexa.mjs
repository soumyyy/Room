// Alexa Smart Home (API v3) adapter: directive envelope in, response envelope out.
//
// The Lambda in room-alexa/ forwards Alexa's raw directive to POST /v2/alexa; this module turns it into
// controller calls (see docs/v2-contract.md) and answers in Alexa's shape. It never claims success that
// the controller did not confirm: apply() → ok:false becomes an ErrorResponse.
//
// Endpoint ids: Alexa allows ':' but we map it to '-' anyway ("group:left" ↔ "group-left") so the ids
// are safe in URLs, logs and the Alexa app. The reverse lookup goes through controller.list().
//
// AC fan speed is an Alexa.RangeController (instance "AC.FanSpeed", friendly name asset
// Alexa.Setting.FanSpeed), which is what Amazon's air-conditioner device template recommends.
// Range 0–3: 0 = auto, 1 = low, 2 = medium, 3 = high, each also a named preset.

import { createHash, randomUUID } from "node:crypto";

const LIGHT_CT_MIN = 2200;
const LIGHT_CT_MAX = 6500;
const CT_STEPS = [2200, 2700, 4000, 5500, 6500];
const LIGHT_MIN_BRIGHTNESS = 10;
export const AC_MIN_C = 16;
export const AC_MAX_C = 30;
const FAN_INSTANCE = "AC.FanSpeed";
const WINDS = ["auto", "low", "mid", "high"]; // index = Alexa rangeValue
const SCENE_INSTANCE_CAUSE = "VOICE_INTERACTION";
const LOCALES = ["en-US", "en-IN"];

export const toEndpointId = (id) => id.replace(/[^A-Za-z0-9 _\-=#;?@&]/g, "-");

// ---------- small builders ----------

const text = (value) => LOCALES.map((locale) => ({ "@type": "text", value: { text: value, locale } }));
const asset = (assetId) => ({ "@type": "asset", value: { assetId } });

function capability(iface, supported, extra = {}) {
  return {
    type: "AlexaInterface",
    interface: iface,
    version: "3",
    ...(supported && {
      properties: { supported: supported.map((name) => ({ name })), proactivelyReported: false, retrievable: true },
    }),
    ...extra,
  };
}

const BASE_CAPS = [capability("Alexa"), { ...capability("Alexa.EndpointHealth", ["connectivity"]), version: "3.1" }];

function fanSpeedCapability() {
  const preset = (rangeValue, names) => ({ rangeValue, presetResources: { friendlyNames: names } });
  return {
    ...capability("Alexa.RangeController", ["rangeValue"]),
    instance: FAN_INSTANCE,
    capabilityResources: { friendlyNames: [asset("Alexa.Setting.FanSpeed"), ...text("Fan Speed")] },
    configuration: {
      supportedRange: { minimumValue: 0, maximumValue: WINDS.length - 1, precision: 1 },
      presets: [
        preset(0, [...text("Auto"), ...text("Automatic")]),
        preset(1, [asset("Alexa.Value.Low"), asset("Alexa.Value.Minimum"), ...text("Low")]),
        preset(2, [...text("Medium")]),
        preset(3, [asset("Alexa.Value.High"), asset("Alexa.Value.Maximum"), ...text("High")]),
      ],
    },
  };
}

function describe(device) {
  const base = {
    endpointId: toEndpointId(device.id),
    manufacturerName: "Room",
    friendlyName: device.name,
    description: `Room ${device.kind === "scene" ? "scene" : device.kind}`,
    additionalAttributes: { manufacturer: "Room", model: `room-${device.kind}`, customIdentifier: device.id },
    cookie: {},
  };
  switch (device.kind) {
    case "light":
      return {
        ...base,
        displayCategories: ["LIGHT"],
        capabilities: [
          capability("Alexa.PowerController", ["powerState"]),
          capability("Alexa.BrightnessController", ["brightness"]),
          capability("Alexa.ColorController", ["color"]),
          capability("Alexa.ColorTemperatureController", ["colorTemperatureInKelvin"]),
          ...BASE_CAPS,
        ],
      };
    case "switch":
      return {
        ...base,
        displayCategories: [device.category === "FAN" ? "FAN" : "LIGHT"],
        capabilities: [capability("Alexa.PowerController", ["powerState"]), ...BASE_CAPS],
      };
    case "ac":
      return {
        ...base,
        displayCategories: ["AIR_CONDITIONER"],
        capabilities: [
          capability("Alexa.PowerController", ["powerState"]),
          {
            ...capability("Alexa.ThermostatController", ["targetSetpoint", "thermostatMode"]),
            version: "3.2",
            configuration: { supportedModes: ["COOL", "HEAT", "AUTO", "OFF"], supportsScheduling: false },
          },
          fanSpeedCapability(),
          ...BASE_CAPS,
        ],
      };
    case "scene":
      return {
        ...base,
        displayCategories: ["SCENE_TRIGGER"],
        capabilities: [{ ...capability("Alexa.SceneController"), supportsDeactivation: false }, capability("Alexa")],
      };
    default:
      return null;
  }
}

// ---------- colour maths ----------

export function hsbToRgb({ hue, saturation, brightness }) {
  const h = (((hue % 360) + 360) % 360) / 60;
  const c = brightness * saturation;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = brightness - c;
  const [r, g, b] = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h) % 6];
  return { r: Math.round((r + m) * 255), g: Math.round((g + m) * 255), b: Math.round((b + m) * 255) };
}

export function rgbToHsb({ r, g, b }) {
  const [rr, gg, bb] = [r / 255, g / 255, b / 255];
  const max = Math.max(rr, gg, bb);
  const d = max - Math.min(rr, gg, bb);
  let hue = 0;
  if (d) hue = max === rr ? ((gg - bb) / d) % 6 : max === gg ? (bb - rr) / d + 2 : (rr - gg) / d + 4;
  hue = Math.round(((hue * 60 + 360) % 360) * 100) / 100;
  const round4 = (n) => Math.round(n * 10000) / 10000;
  return { hue, saturation: max ? round4(d / max) : 0, brightness: round4(max) };
}

const toCelsius = ({ value, scale = "CELSIUS" }) =>
  scale === "FAHRENHEIT" ? ((value - 32) * 5) / 9 : scale === "KELVIN" ? value - 273.15 : value;
const deltaToCelsius = ({ value, scale = "CELSIUS" }) => (scale === "FAHRENHEIT" ? (value * 5) / 9 : value);
const roundHalf = (n) => Math.round(n * 2) / 2;

// ---------- errors ----------

class AlexaError extends Error {
  constructor(type, message, extra = {}, namespace = "Alexa") {
    super(message);
    this.type = type;
    this.extra = extra;
    this.namespace = namespace;
  }
}

const tempRange = () => ({
  minimumValue: { value: AC_MIN_C, scale: "CELSIUS" },
  maximumValue: { value: AC_MAX_C, scale: "CELSIUS" },
});

// ---------- LWA verifier ----------

/**
 * Checks an Alexa bearer token against Login with Amazon and accepts only the listed user ids.
 * Results are cached per token hash for an hour (LWA access tokens live one hour). Network or
 * HTTP failures return false and are not cached, so a transient outage does not lock the owner out.
 */
export function createLwaVerifier({ allowedUserIds, fetch = globalThis.fetch, ttlMs = 3_600_000, now = Date.now, log = () => {} }) {
  const allowed = new Set((allowedUserIds ?? []).filter(Boolean));
  const cache = new Map(); // sha256(token) → { ok, until }
  return async function verifyUser(token) {
    // With no allowed ids yet, still look the user up so the log shows the id to allow (fails closed).
    if (!token || typeof token !== "string") return false;
    const key = createHash("sha256").update(token).digest("hex");
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.ok;
    try {
      const response = await fetch("https://api.amazon.com/user/profile", {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      });
      if (response.status === 401 || response.status === 400) {
        cache.set(key, { ok: false, until: now() + 60_000 });
        return false;
      }
      if (!response.ok) return false;
      const profile = await response.json();
      const ok = allowed.has(profile?.user_id);
      if (!ok) log(`alexa lwa rejected user ${profile?.user_id}`);
      if (cache.size > 100) cache.clear();
      cache.set(key, { ok, until: now() + (ok ? ttlMs : 60_000) });
      return ok;
    } catch (error) {
      log(`alexa lwa check failed: ${error.message}`);
      return false;
    }
  };
}

// ---------- adapter ----------

export function createAlexa({ controller, verifyUser, log = console.log, now = () => new Date() }) {
  if (!controller || typeof verifyUser !== "function") throw new Error("createAlexa needs controller and verifyUser");

  const iso = () => now().toISOString();

  function respond(header, { namespace = "Alexa", name = "Response", endpointId, payload = {}, properties } = {}) {
    const event = {
      header: {
        namespace,
        name,
        messageId: randomUUID(),
        ...(header?.correlationToken && { correlationToken: header.correlationToken }),
        payloadVersion: "3",
      },
      ...(endpointId && { endpoint: { endpointId } }),
      payload,
    };
    return properties ? { event, context: { properties } } : { event };
  }

  function errorResponse(header, endpointId, type, message, extra = {}, namespace = "Alexa") {
    return respond(header, { namespace, name: "ErrorResponse", endpointId, payload: { type, message, ...extra } });
  }

  async function devices() {
    return (await controller.list()).filter((device) => describe(device));
  }

  async function find(endpointId) {
    const device = (await devices()).find((d) => toEndpointId(d.id) === endpointId);
    if (!device) throw new AlexaError("NO_SUCH_ENDPOINT", `No endpoint ${endpointId}`);
    return device;
  }

  function properties(device, reading, at = reading.updatedAt ?? iso()) {
    const prop = (namespace, name, value, extra = {}) => ({
      namespace,
      ...extra,
      name,
      value,
      timeOfSample: at,
      uncertaintyInMilliseconds: device.kind === "ac" ? 500 : 0,
    });
    const s = reading.state ?? {};
    const list = [];
    if (device.kind !== "scene") list.push(prop("Alexa.PowerController", "powerState", s.power ? "ON" : "OFF"));
    if (device.kind === "light") {
      if (s.brightness != null) list.push(prop("Alexa.BrightnessController", "brightness", s.brightness));
      if (s.color) list.push(prop("Alexa.ColorController", "color", rgbToHsb(s.color)));
      if (s.colorTemp != null) list.push(prop("Alexa.ColorTemperatureController", "colorTemperatureInKelvin", s.colorTemp));
    }
    if (device.kind === "ac") {
      list.push(prop("Alexa.ThermostatController", "thermostatMode", s.power ? thermostatMode(s.mode) : "OFF"));
      if (s.temp != null) list.push(prop("Alexa.ThermostatController", "targetSetpoint", { value: s.temp, scale: "CELSIUS" }));
      const speed = WINDS.indexOf(s.wind);
      if (speed >= 0) list.push(prop("Alexa.RangeController", "rangeValue", speed, { instance: FAN_INSTANCE }));
    }
    list.push(prop("Alexa.EndpointHealth", "connectivity", { value: reading.reachable === false ? "UNREACHABLE" : "OK" }));
    return list;
  }

  // Dry and fan-only have no Alexa ThermostatMode; AUTO is the nearest honest-ish value.
  function thermostatMode(mode) {
    return { cool: "COOL", heat: "HEAT", auto: "AUTO" }[mode] ?? "AUTO";
  }

  function expectKind(device, ...kinds) {
    if (!kinds.includes(device.kind))
      throw new AlexaError("INVALID_DIRECTIVE", `${device.name} does not support this directive`);
  }

  function number(value, what) {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new AlexaError("INVALID_DIRECTIVE", `${what} must be a number`);
    return value;
  }

  // Turns a directive into a controller patch. `state` is the current state, for relative changes.
  function patchFor(device, { namespace, name, instance }, payload, state) {
    const key = `${namespace}.${name}`;
    switch (key) {
      case "Alexa.PowerController.TurnOn":
        expectKind(device, "light", "switch", "ac");
        return { power: true };
      case "Alexa.PowerController.TurnOff":
        expectKind(device, "light", "switch", "ac");
        return { power: false };

      case "Alexa.BrightnessController.SetBrightness": {
        expectKind(device, "light");
        const value = number(payload.brightness, "brightness");
        if (value < 0 || value > 100)
          throw new AlexaError("VALUE_OUT_OF_RANGE", `Brightness ${value} is out of range`, {
            validRange: { minimumValue: 0, maximumValue: 100 },
          });
        if (value === 0) return { power: false };
        return { power: true, brightness: Math.max(LIGHT_MIN_BRIGHTNESS, Math.round(value)) };
      }
      case "Alexa.BrightnessController.AdjustBrightness": {
        expectKind(device, "light");
        const delta = number(payload.brightnessDelta, "brightnessDelta");
        if (delta < -100 || delta > 100)
          throw new AlexaError("VALUE_OUT_OF_RANGE", `Brightness delta ${delta} is out of range`, {
            validRange: { minimumValue: -100, maximumValue: 100 },
          });
        const next = Math.round((state.brightness ?? 100) + delta);
        return { power: true, brightness: Math.min(100, Math.max(LIGHT_MIN_BRIGHTNESS, next)) };
      }

      case "Alexa.ColorController.SetColor": {
        expectKind(device, "light");
        const { hue, saturation, brightness } = payload.color ?? {};
        for (const [value, what] of [[hue, "hue"], [saturation, "saturation"], [brightness, "brightness"]]) number(value, what);
        if (hue < 0 || hue > 360 || saturation < 0 || saturation > 1 || brightness < 0 || brightness > 1)
          throw new AlexaError("VALUE_OUT_OF_RANGE", "Colour is out of range");
        return { power: true, color: hsbToRgb({ hue, saturation, brightness }) };
      }

      case "Alexa.ColorTemperatureController.SetColorTemperature": {
        expectKind(device, "light");
        const kelvin = number(payload.colorTemperatureInKelvin, "colorTemperatureInKelvin");
        if (kelvin < 1000 || kelvin > 10000)
          throw new AlexaError("VALUE_OUT_OF_RANGE", `Colour temperature ${kelvin} K is out of range`, {
            validRange: { minimumValue: LIGHT_CT_MIN, maximumValue: LIGHT_CT_MAX },
          });
        // Alexa's named whites run 2200–7000 K; clamp to what the bulbs do rather than refuse "cool white".
        return { power: true, colorTemp: Math.min(LIGHT_CT_MAX, Math.max(LIGHT_CT_MIN, Math.round(kelvin))) };
      }
      case "Alexa.ColorTemperatureController.IncreaseColorTemperature":
      case "Alexa.ColorTemperatureController.DecreaseColorTemperature": {
        expectKind(device, "light");
        const current = state.colorTemp ?? 4000;
        const up = name.startsWith("Increase");
        const next = up
          ? (CT_STEPS.find((k) => k > current) ?? LIGHT_CT_MAX)
          : (CT_STEPS.findLast((k) => k < current) ?? LIGHT_CT_MIN);
        return { power: true, colorTemp: next };
      }

      case "Alexa.ThermostatController.SetTargetTemperature": {
        expectKind(device, "ac");
        if (!payload.targetSetpoint) throw new AlexaError("INVALID_DIRECTIVE", "Only a single target setpoint is supported");
        const celsius = roundHalf(toCelsius({ ...payload.targetSetpoint, value: number(payload.targetSetpoint.value, "targetSetpoint") }));
        if (celsius < AC_MIN_C || celsius > AC_MAX_C)
          throw new AlexaError("TEMPERATURE_VALUE_OUT_OF_RANGE", `${celsius} °C is outside ${AC_MIN_C}–${AC_MAX_C} °C`, {
            validRange: tempRange(),
          });
        return { power: true, temp: Math.round(celsius) };
      }
      case "Alexa.ThermostatController.AdjustTargetTemperature": {
        expectKind(device, "ac");
        const delta = payload.targetSetpointDelta;
        if (!delta) throw new AlexaError("INVALID_DIRECTIVE", "targetSetpointDelta is required");
        const next = Math.round((state.temp ?? 24) + deltaToCelsius({ ...delta, value: number(delta.value, "targetSetpointDelta") }));
        if (next < AC_MIN_C || next > AC_MAX_C)
          throw new AlexaError("TEMPERATURE_VALUE_OUT_OF_RANGE", `${next} °C is outside ${AC_MIN_C}–${AC_MAX_C} °C`, {
            validRange: tempRange(),
          });
        return { power: true, temp: next };
      }
      case "Alexa.ThermostatController.SetThermostatMode": {
        expectKind(device, "ac");
        const mode = payload.thermostatMode?.value;
        if (mode === "OFF") return { power: false };
        const ours = { COOL: "cool", HEAT: "heat", AUTO: "auto" }[mode];
        if (!ours) throw new AlexaError("UNSUPPORTED_THERMOSTAT_MODE", `Mode ${mode} is not supported`, {}, "Alexa.ThermostatController");
        return { power: true, mode: ours };
      }

      case "Alexa.RangeController.SetRangeValue":
      case "Alexa.RangeController.AdjustRangeValue": {
        expectKind(device, "ac");
        if (instance !== FAN_INSTANCE) throw new AlexaError("INVALID_DIRECTIVE", `Unknown range instance ${instance}`);
        let value;
        if (name === "SetRangeValue") value = number(payload.rangeValue, "rangeValue");
        else {
            const current = Math.max(1, WINDS.indexOf(state.wind)); // adjusting from auto starts at low
          value = Math.min(3, Math.max(1, current + Math.sign(number(payload.rangeValueDelta, "rangeValueDelta"))));
        }
        if (!Number.isInteger(value) || value < 0 || value > 3)
          throw new AlexaError("VALUE_OUT_OF_RANGE", `Fan speed ${value} is out of range`, {
            validRange: { minimumValue: 0, maximumValue: 3 },
          });
        return { wind: WINDS[value] };
      }
    }
    throw new AlexaError("INVALID_DIRECTIVE", `Unsupported directive ${key}`);
  }

  async function control(header, endpointId, payload) {
    const device = await find(endpointId);
    if (device.kind === "scene") {
      if (header.namespace !== "Alexa.SceneController" || header.name !== "Activate")
        throw new AlexaError("INVALID_DIRECTIVE", `${device.name} only supports Activate`);
      const which = device.id.split(":")[1];
      const result = await controller.scene(which);
      const failed = (result?.results ?? []).filter((r) => r.error);
      log(`alexa scene ${which} ok=${result?.ok} failed=${failed.map((f) => f.device).join(",")}`);
      if (!result?.ok)
        throw new AlexaError(
          "ENDPOINT_UNREACHABLE",
          `${device.name} did not complete${failed.length ? `: ${failed.map((f) => `${f.device} (${f.error})`).join(", ")}` : ""}`,
        );
      return respond(header, {
        namespace: "Alexa.SceneController",
        name: "ActivationStarted",
        endpointId,
        payload: { cause: { type: SCENE_INSTANCE_CAUSE }, timestamp: iso() },
      });
    }
    if (header.namespace === "Alexa.SceneController") throw new AlexaError("INVALID_DIRECTIVE", `${device.name} is not a scene`);

    const before = await controller.read(device.id);
    if (!before || before.reachable === false) throw new AlexaError("ENDPOINT_UNREACHABLE", `${device.name} is unreachable`);
    const patch = patchFor(device, header, payload ?? {}, before.state ?? {});
    const result = await controller.apply(device.id, patch);
    log(`alexa ${header.namespace}.${header.name} ${device.id} ${JSON.stringify(patch)} ok=${result?.ok}`);
    if (!result?.ok)
      throw new AlexaError("ENDPOINT_UNREACHABLE", `${device.name} did not confirm${result?.error ? `: ${result.error}` : ""}`);
    return respond(header, {
      endpointId,
      properties: properties(device, { reachable: true, state: result.state ?? { ...before.state, ...patch } }, iso()),
    });
  }

  function tokenOf(directive) {
    const { header, endpoint, payload } = directive;
    if (header.namespace === "Alexa.Authorization") return payload?.grantee?.token;
    if (header.namespace === "Alexa.Discovery") return payload?.scope?.token;
    return endpoint?.scope?.token;
  }

  async function handle(envelope) {
    const directive = envelope?.directive;
    const header = directive?.header;
    const endpointId = directive?.endpoint?.endpointId;
    if (!header?.namespace || !header?.name) return errorResponse(header, endpointId, "INVALID_DIRECTIVE", "Missing directive header");
    try {
      let authorized = false;
      try {
        authorized = (await verifyUser(tokenOf(directive))) === true;
      } catch {
        authorized = false;
      }
      if (!authorized) {
        log(`alexa rejected ${header.namespace}.${header.name}: bad credential`);
        return errorResponse(header, endpointId, "INVALID_AUTHORIZATION_CREDENTIAL", "The access token is not valid for this hub");
      }

      if (header.namespace === "Alexa.Discovery" && header.name === "Discover") {
        const endpoints = (await devices()).map(describe);
        return respond(header, { namespace: "Alexa.Discovery", name: "Discover.Response", payload: { endpoints } });
      }
      if (header.namespace === "Alexa.Authorization" && header.name === "AcceptGrant") {
        log(`alexa AcceptGrant (${directive.payload?.grant?.type ?? "unknown grant"}); not storing it yet`);
        return respond(header, { namespace: "Alexa.Authorization", name: "AcceptGrant.Response" });
      }
      if (!endpointId) throw new AlexaError("INVALID_DIRECTIVE", "Directive has no endpoint");
      if (header.namespace === "Alexa" && header.name === "ReportState") {
        const device = await find(endpointId);
        if (device.kind === "scene") throw new AlexaError("INVALID_DIRECTIVE", "Scenes have no state");
        const reading = await controller.read(device.id);
        if (!reading) throw new AlexaError("ENDPOINT_UNREACHABLE", `${device.name} is unreachable`);
        // An unreachable device still reports its last known state, with connectivity UNREACHABLE.
        return respond(header, { name: "StateReport", endpointId, properties: properties(device, reading) });
      }
      return await control(header, endpointId, directive.payload);
    } catch (error) {
      if (error instanceof AlexaError) return errorResponse(header, endpointId, error.type, error.message, error.extra, error.namespace);
      log(`alexa internal error on ${header.namespace}.${header.name}: ${error.stack ?? error}`);
      return errorResponse(header, endpointId, "INTERNAL_ERROR", "The hub hit an unexpected error");
    }
  }

  return { handle };
}

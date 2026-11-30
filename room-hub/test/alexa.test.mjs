// Alexa adapter: fixture directives (shaped after Amazon's v3 examples) against a fake controller.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAlexa, createLwaVerifier, hsbToRgb, rgbToHsb } from "../src/alexa.mjs";

const TOKEN = "Atza|IwEBIExampleAccessTokenFromLoginWithAmazon";
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/alexa/${name}.json`, import.meta.url), "utf8"));

const DEVICES = [
  { id: "left-1", kind: "light", name: "Left Light 1", group: "left" },
  { id: "left-2", kind: "light", name: "Left Light 2", group: "left" },
  { id: "right-1", kind: "light", name: "Right Light 1", group: "right" },
  { id: "group:left", kind: "light", name: "Left Lights", members: ["left-1", "left-2"] },
  { id: "group:right", kind: "light", name: "Right Lights", members: ["right-1"] },
  { id: "group:all", kind: "light", name: "Room Lights", members: ["left-1", "left-2", "right-1"] },
  { id: "tube", kind: "switch", name: "Tube Light", category: "LIGHT" },
  { id: "fan", kind: "switch", name: "Fan", category: "FAN" },
  { id: "ac", kind: "ac", name: "AC" },
  { id: "scene:enter", kind: "scene", name: "Enter Room" },
  { id: "scene:leave", kind: "scene", name: "Leave Room" },
];

function fakeController({ unreachable = [], failing = [], sceneOk = true } = {}) {
  const light = () => ({ power: true, brightness: 60, colorTemp: 2700, color: null });
  const state = {
    "left-1": light(),
    "left-2": light(),
    "right-1": light(),
    "group:left": light(),
    "group:right": light(),
    "group:all": light(),
    tube: { power: false },
    fan: { power: true },
    ac: { power: false, mode: "cool", temp: 24, wind: "auto" },
  };
  const calls = [];
  return {
    calls,
    state,
    list: () => DEVICES,
    read: async (id) => ({ id, reachable: !unreachable.includes(id), state: structuredClone(state[id]), updatedAt: "2026-11-30T09:00:00.000Z" }),
    apply: async (id, patch) => {
      calls.push({ id, patch });
      if (failing.includes(id)) return { ok: false, state: structuredClone(state[id]), error: "bulb did not confirm" };
      if (patch.color) patch = { ...patch, colorTemp: null };
      if (patch.colorTemp) patch = { ...patch, color: null };
      Object.assign(state[id], patch);
      return { ok: true, state: structuredClone(state[id]) };
    },
    scene: async (which) => {
      calls.push({ scene: which });
      return sceneOk
        ? { ok: true, results: [{ device: "tube", status: "ok" }] }
        : { ok: false, results: [{ device: "tube", status: "ok" }, { device: "ac", status: "failed", error: "blaster offline" }] };
    },
  };
}

function setup(options = {}) {
  const controller = fakeController(options);
  const tokens = [];
  const alexa = createAlexa({
    controller,
    verifyUser: async (token) => (tokens.push(token), token === TOKEN),
    log: () => {},
  });
  return { alexa, controller, tokens };
}

const prop = (response, namespace, name) =>
  response.context?.properties.find((p) => p.namespace === namespace && p.name === name)?.value;

function assertResponse(response, directive, { namespace = "Alexa", name = "Response" } = {}) {
  const { header } = response.event;
  assert.equal(header.namespace, namespace);
  assert.equal(header.name, name);
  assert.equal(header.payloadVersion, "3");
  assert.match(header.messageId, /^[0-9a-f-]{36}$/);
  assert.notEqual(header.messageId, directive.directive.header.messageId);
  assert.equal(header.correlationToken, directive.directive.header.correlationToken);
  if (directive.directive.endpoint) assert.equal(response.event.endpoint.endpointId, directive.directive.endpoint.endpointId);
}

function assertError(response, type, endpointId) {
  assert.equal(response.event.header.name, "ErrorResponse");
  assert.equal(response.event.payload.type, type);
  assert.ok(response.event.payload.message);
  if (endpointId) assert.equal(response.event.endpoint.endpointId, endpointId);
  assert.equal(response.context, undefined);
}

function withEndpoint(directive, endpointId) {
  const copy = structuredClone(directive);
  copy.directive.endpoint.endpointId = endpointId;
  return copy;
}

function withPayload(directive, payload) {
  const copy = structuredClone(directive);
  copy.directive.payload = payload;
  return copy;
}

// ---------- discovery and authorization ----------

test("Discover lists every device with Alexa-safe ids and the right capabilities", async () => {
  const { alexa, tokens } = setup();
  const directive = fixture("discover");
  const response = await alexa.handle(directive);
  assertResponse(response, directive, { namespace: "Alexa.Discovery", name: "Discover.Response" });
  assert.equal(response.event.header.correlationToken, undefined);
  assert.deepEqual(tokens, [TOKEN]);

  const endpoints = response.event.payload.endpoints;
  assert.deepEqual(
    endpoints.map((e) => [e.endpointId, e.friendlyName, e.displayCategories[0]]),
    [
      ["left-1", "Left Light 1", "LIGHT"],
      ["left-2", "Left Light 2", "LIGHT"],
      ["right-1", "Right Light 1", "LIGHT"],
      ["group-left", "Left Lights", "LIGHT"],
      ["group-right", "Right Lights", "LIGHT"],
      ["group-all", "Room Lights", "LIGHT"],
      ["tube", "Tube Light", "LIGHT"],
      ["fan", "Fan", "FAN"],
      ["ac", "AC", "AIR_CONDITIONER"],
      ["scene-enter", "Enter Room", "SCENE_TRIGGER"],
      ["scene-leave", "Leave Room", "SCENE_TRIGGER"],
    ],
  );
  for (const endpoint of endpoints) {
    assert.match(endpoint.endpointId, /^[A-Za-z0-9 _\-=#;?@&]{1,256}$/);
    assert.ok(endpoint.capabilities.some((c) => c.interface === "Alexa" && c.version === "3"));
    for (const c of endpoint.capabilities.filter((c) => c.properties)) {
      assert.equal(c.properties.retrievable, true);
      assert.equal(c.properties.proactivelyReported, false);
    }
  }
  const ifaces = (id) => endpoints.find((e) => e.endpointId === id).capabilities.map((c) => c.interface);
  assert.deepEqual(ifaces("group-left"), [
    "Alexa.PowerController",
    "Alexa.BrightnessController",
    "Alexa.ColorController",
    "Alexa.ColorTemperatureController",
    "Alexa",
    "Alexa.EndpointHealth",
  ]);
  assert.deepEqual(ifaces("fan"), ["Alexa.PowerController", "Alexa", "Alexa.EndpointHealth"]);
  assert.deepEqual(ifaces("scene-leave"), ["Alexa.SceneController", "Alexa"]);

  const ac = endpoints.find((e) => e.endpointId === "ac");
  const thermostat = ac.capabilities.find((c) => c.interface === "Alexa.ThermostatController");
  assert.equal(thermostat.version, "3.2");
  assert.deepEqual(thermostat.configuration.supportedModes, ["COOL", "HEAT", "AUTO", "OFF"]);
  const fanSpeed = ac.capabilities.find((c) => c.interface === "Alexa.RangeController");
  assert.equal(fanSpeed.instance, "AC.FanSpeed");
  assert.deepEqual(fanSpeed.capabilityResources.friendlyNames[0], { "@type": "asset", value: { assetId: "Alexa.Setting.FanSpeed" } });
  assert.deepEqual(fanSpeed.configuration.supportedRange, { minimumValue: 0, maximumValue: 3, precision: 1 });
  assert.deepEqual(
    fanSpeed.configuration.presets.map((p) => p.presetResources.friendlyNames.find((n) => n["@type"] === "text").value.text),
    ["Auto", "Low", "Medium", "High"],
  );
  const leave = endpoints.find((e) => e.endpointId === "scene-leave");
  assert.equal(leave.capabilities[0].supportsDeactivation, false);
});

test("AcceptGrant checks the grantee token and answers AcceptGrant.Response", async () => {
  const { alexa, tokens } = setup();
  const directive = fixture("accept-grant");
  const response = await alexa.handle(directive);
  assertResponse(response, directive, { namespace: "Alexa.Authorization", name: "AcceptGrant.Response" });
  assert.deepEqual(response.event.payload, {});
  assert.deepEqual(tokens, [TOKEN]);
});

test("every directive with a bad token is refused before touching the controller", async () => {
  const names = ["discover", "accept-grant", "report-state", "turn-on", "set-target-temperature", "activate-scene"];
  for (const name of names) {
    const { alexa, controller } = setup();
    const directive = JSON.parse(JSON.stringify(fixture(name)).replaceAll(TOKEN, "Atza|stolen"));
    const response = await alexa.handle(directive);
    assertError(response, "INVALID_AUTHORIZATION_CREDENTIAL");
    assert.equal(response.event.header.correlationToken, directive.directive.header.correlationToken);
    assert.deepEqual(controller.calls, [], name);
  }
  // A verifier that throws fails closed too, as does a directive without any token.
  const controller = fakeController();
  const alexa = createAlexa({ controller, verifyUser: async () => { throw new Error("lwa down"); }, log: () => {} });
  assertError(await alexa.handle(fixture("turn-on")), "INVALID_AUTHORIZATION_CREDENTIAL", "tube");
  const { alexa: strict } = setup();
  const anonymous = fixture("turn-on");
  delete anonymous.directive.endpoint.scope;
  assertError(await strict.handle(anonymous), "INVALID_AUTHORIZATION_CREDENTIAL", "tube");
});

// ---------- state ----------

test("ReportState returns a StateReport for a light group", async () => {
  const { alexa } = setup();
  const directive = fixture("report-state");
  const response = await alexa.handle(directive);
  assertResponse(response, directive, { name: "StateReport" });
  assert.equal(prop(response, "Alexa.PowerController", "powerState"), "ON");
  assert.equal(prop(response, "Alexa.BrightnessController", "brightness"), 60);
  assert.equal(prop(response, "Alexa.ColorTemperatureController", "colorTemperatureInKelvin"), 2700);
  assert.deepEqual(prop(response, "Alexa.EndpointHealth", "connectivity"), { value: "OK" });
  for (const p of response.context.properties) assert.equal(p.timeOfSample, "2026-11-30T09:00:00.000Z");
});

test("ReportState for the AC reports mode, setpoint and fan speed", async () => {
  const { alexa, controller } = setup();
  controller.state.ac = { power: true, mode: "heat", temp: 27, wind: "mid" };
  const response = await alexa.handle(withEndpoint(fixture("report-state"), "ac"));
  assert.equal(prop(response, "Alexa.PowerController", "powerState"), "ON");
  assert.equal(prop(response, "Alexa.ThermostatController", "thermostatMode"), "HEAT");
  assert.deepEqual(prop(response, "Alexa.ThermostatController", "targetSetpoint"), { value: 27, scale: "CELSIUS" });
  const range = response.context.properties.find((p) => p.namespace === "Alexa.RangeController");
  assert.deepEqual([range.instance, range.value], ["AC.FanSpeed", 2]);
});

test("ReportState for an unreachable device says UNREACHABLE", async () => {
  const { alexa } = setup({ unreachable: ["tube"] });
  const response = await alexa.handle(withEndpoint(fixture("report-state"), "tube"));
  assert.equal(response.event.header.name, "StateReport");
  assert.deepEqual(prop(response, "Alexa.EndpointHealth", "connectivity"), { value: "UNREACHABLE" });
});

// ---------- power, brightness, colour ----------

test("TurnOn and TurnOff drive the switchboard and report the new power state", async () => {
  const { alexa, controller } = setup();
  const on = fixture("turn-on");
  const response = await alexa.handle(on);
  assertResponse(response, on);
  assert.deepEqual(controller.calls, [{ id: "tube", patch: { power: true } }]);
  assert.equal(prop(response, "Alexa.PowerController", "powerState"), "ON");
  assert.deepEqual(prop(response, "Alexa.EndpointHealth", "connectivity"), { value: "OK" });

  const off = fixture("turn-off");
  const offResponse = await alexa.handle(off);
  assertResponse(offResponse, off);
  assert.equal(controller.state.fan.power, false);
  assert.equal(prop(offResponse, "Alexa.PowerController", "powerState"), "OFF");
});

test("TurnOff on the AC turns it off", async () => {
  const { alexa, controller } = setup();
  controller.state.ac.power = true;
  const response = await alexa.handle(withEndpoint(fixture("turn-off"), "ac"));
  assert.equal(controller.state.ac.power, false);
  assert.equal(prop(response, "Alexa.ThermostatController", "thermostatMode"), "OFF");
});

test("SetBrightness and AdjustBrightness address light groups", async () => {
  const { alexa, controller } = setup();
  const set = fixture("set-brightness");
  const response = await alexa.handle(set);
  assertResponse(response, set);
  assert.deepEqual(controller.calls.at(-1), { id: "group:left", patch: { power: true, brightness: 40 } });
  assert.equal(prop(response, "Alexa.BrightnessController", "brightness"), 40);

  const adjust = fixture("adjust-brightness");
  const adjusted = await alexa.handle(adjust);
  assertResponse(adjusted, adjust);
  assert.deepEqual(controller.calls.at(-1), { id: "group:all", patch: { power: true, brightness: 35 } });
  // Dimming past the floor stops at the bulbs' minimum instead of failing.
  await alexa.handle(withPayload(adjust, { brightnessDelta: -100 }));
  assert.equal(controller.state["group:all"].brightness, 10);
  // Zero means off.
  await alexa.handle(withPayload(set, { brightness: 0 }));
  assert.deepEqual(controller.calls.at(-1), { id: "group:left", patch: { power: false } });
});

test("brightness outside 0–100 is VALUE_OUT_OF_RANGE", async () => {
  const { alexa, controller } = setup();
  const response = await alexa.handle(withPayload(fixture("set-brightness"), { brightness: 140 }));
  assertError(response, "VALUE_OUT_OF_RANGE", "group-left");
  assert.deepEqual(response.event.payload.validRange, { minimumValue: 0, maximumValue: 100 });
  assert.deepEqual(controller.calls, []);
});

test("SetColor converts HSB to RGB and reports the colour back", async () => {
  const { alexa, controller } = setup();
  const directive = fixture("set-color");
  const response = await alexa.handle(directive);
  assertResponse(response, directive);
  assert.deepEqual(controller.calls[0], { id: "left-1", patch: { power: true, color: { r: 166, g: 48, b: 66 } } });
  const color = prop(response, "Alexa.ColorController", "color");
  assert.ok(Math.abs(color.hue - 350.5) < 1.5);
  assert.ok(Math.abs(color.saturation - 0.7138) < 0.01);
  assert.ok(Math.abs(color.brightness - 0.6524) < 0.01);
  assert.equal(prop(response, "Alexa.ColorTemperatureController", "colorTemperatureInKelvin"), undefined);

  assertError(await alexa.handle(withPayload(directive, { color: { hue: 400, saturation: 1, brightness: 1 } })), "VALUE_OUT_OF_RANGE");
});

test("HSB ↔ RGB round-trips the primaries", () => {
  assert.deepEqual(hsbToRgb({ hue: 0, saturation: 1, brightness: 1 }), { r: 255, g: 0, b: 0 });
  assert.deepEqual(hsbToRgb({ hue: 120, saturation: 1, brightness: 1 }), { r: 0, g: 255, b: 0 });
  assert.deepEqual(hsbToRgb({ hue: 240, saturation: 1, brightness: 1 }), { r: 0, g: 0, b: 255 });
  assert.deepEqual(hsbToRgb({ hue: 360, saturation: 0, brightness: 1 }), { r: 255, g: 255, b: 255 });
  assert.deepEqual(rgbToHsb({ r: 0, g: 0, b: 255 }), { hue: 240, saturation: 1, brightness: 1 });
});

test("colour temperature: set, clamp, step up and down", async () => {
  const { alexa, controller } = setup();
  const set = fixture("set-color-temperature");
  const response = await alexa.handle(set);
  assertResponse(response, set);
  assert.deepEqual(controller.calls.at(-1), { id: "group:right", patch: { power: true, colorTemp: 5000 } });
  assert.equal(prop(response, "Alexa.ColorTemperatureController", "colorTemperatureInKelvin"), 5000);

  await alexa.handle(withPayload(set, { colorTemperatureInKelvin: 7000 })); // Alexa's "cool white"
  assert.equal(controller.state["group:right"].colorTemp, 6500);
  assertError(await alexa.handle(withPayload(set, { colorTemperatureInKelvin: 12000 })), "VALUE_OUT_OF_RANGE", "group-right");

  const up = fixture("increase-color-temperature");
  assertResponse(await alexa.handle(up), up);
  assert.equal(controller.state["group:left"].colorTemp, 4000); // 2700 → 4000
  const down = fixture("decrease-color-temperature");
  const downResponse = await alexa.handle(down);
  assertResponse(downResponse, down);
  assert.equal(prop(downResponse, "Alexa.ColorTemperatureController", "colorTemperatureInKelvin"), 2700);
});

// ---------- AC ----------

test("SetTargetTemperature sets the AC in Celsius and turns it on", async () => {
  const { alexa, controller } = setup();
  const directive = fixture("set-target-temperature");
  const response = await alexa.handle(directive);
  assertResponse(response, directive);
  assert.deepEqual(controller.calls[0], { id: "ac", patch: { power: true, temp: 22 } });
  assert.deepEqual(prop(response, "Alexa.ThermostatController", "targetSetpoint"), { value: 22, scale: "CELSIUS" });
  assert.equal(prop(response, "Alexa.ThermostatController", "thermostatMode"), "COOL");
  assert.equal(prop(response, "Alexa.PowerController", "powerState"), "ON");

  await alexa.handle(withPayload(directive, { targetSetpoint: { value: 75, scale: "FAHRENHEIT" } }));
  assert.equal(controller.state.ac.temp, 24);
});

test("temperatures outside 16–30 °C are TEMPERATURE_VALUE_OUT_OF_RANGE", async () => {
  const { alexa, controller } = setup();
  const set = fixture("set-target-temperature");
  for (const targetSetpoint of [{ value: 12, scale: "CELSIUS" }, { value: 31, scale: "CELSIUS" }, { value: 90, scale: "FAHRENHEIT" }]) {
    const response = await alexa.handle(withPayload(set, { targetSetpoint }));
    assertError(response, "TEMPERATURE_VALUE_OUT_OF_RANGE", "ac");
    assert.deepEqual(response.event.payload.validRange, {
      minimumValue: { value: 16, scale: "CELSIUS" },
      maximumValue: { value: 30, scale: "CELSIUS" },
    });
  }
  controller.state.ac.temp = 17;
  assertError(await alexa.handle(fixture("adjust-target-temperature")), "TEMPERATURE_VALUE_OUT_OF_RANGE", "ac");
  assert.deepEqual(controller.calls, []);
});

test("AdjustTargetTemperature is relative to the stored setpoint", async () => {
  const { alexa, controller } = setup();
  const directive = fixture("adjust-target-temperature");
  const response = await alexa.handle(directive);
  assertResponse(response, directive);
  assert.deepEqual(controller.calls[0], { id: "ac", patch: { power: true, temp: 22 } });
});

test("SetThermostatMode maps COOL/HEAT/AUTO/OFF and rejects others", async () => {
  const { alexa, controller } = setup();
  const directive = fixture("set-thermostat-mode");
  const response = await alexa.handle(directive);
  assertResponse(response, directive);
  assert.deepEqual(controller.calls.at(-1), { id: "ac", patch: { power: true, mode: "cool" } });
  assert.equal(prop(response, "Alexa.ThermostatController", "thermostatMode"), "COOL");

  await alexa.handle(withPayload(directive, { thermostatMode: { value: "HEAT" } }));
  assert.equal(controller.state.ac.mode, "heat");
  const off = await alexa.handle(withPayload(directive, { thermostatMode: { value: "OFF" } }));
  assert.equal(controller.state.ac.power, false);
  assert.equal(prop(off, "Alexa.ThermostatController", "thermostatMode"), "OFF");
  assert.equal(prop(off, "Alexa.PowerController", "powerState"), "OFF");

  const eco = await alexa.handle(withPayload(directive, { thermostatMode: { value: "ECO" } }));
  assert.equal(eco.event.header.namespace, "Alexa.ThermostatController");
  assertError(eco, "UNSUPPORTED_THERMOSTAT_MODE", "ac");
});

test("AC fan speed is a RangeController with auto/low/medium/high", async () => {
  const { alexa, controller } = setup();
  const set = fixture("set-range-value");
  const response = await alexa.handle(set);
  assertResponse(response, set);
  assert.deepEqual(controller.calls.at(-1), { id: "ac", patch: { wind: "high" } });
  const range = response.context.properties.find((p) => p.namespace === "Alexa.RangeController");
  assert.deepEqual([range.instance, range.value], ["AC.FanSpeed", 3]);

  const adjust = fixture("adjust-range-value");
  assertResponse(await alexa.handle(adjust), adjust);
  assert.equal(controller.state.ac.wind, "mid");
  await alexa.handle(withPayload(set, { rangeValue: 0 }));
  assert.equal(controller.state.ac.wind, "auto");

  assertError(await alexa.handle(withPayload(set, { rangeValue: 7 })), "VALUE_OUT_OF_RANGE", "ac");
  const wrongInstance = structuredClone(set);
  wrongInstance.directive.header.instance = "Fan.Speed";
  assertError(await alexa.handle(wrongInstance), "INVALID_DIRECTIVE", "ac");
});

// ---------- scenes ----------

test("SceneController Activate runs Leave Room and answers ActivationStarted", async () => {
  const { alexa, controller } = setup();
  const directive = fixture("activate-scene");
  const response = await alexa.handle(directive);
  assertResponse(response, directive, { namespace: "Alexa.SceneController", name: "ActivationStarted" });
  assert.deepEqual(response.event.payload.cause, { type: "VOICE_INTERACTION" });
  assert.ok(Date.parse(response.event.payload.timestamp));
  assert.deepEqual(controller.calls, [{ scene: "leave" }]);

  await alexa.handle(withEndpoint(directive, "scene-enter"));
  assert.deepEqual(controller.calls.at(-1), { scene: "enter" });
});

test("a scene that did not complete is not reported as started", async () => {
  const { alexa } = setup({ sceneOk: false });
  const response = await alexa.handle(fixture("activate-scene"));
  assertError(response, "ENDPOINT_UNREACHABLE", "scene-leave");
  assert.match(response.event.payload.message, /ac \(blaster offline\)/);
});

// ---------- failures ----------

test("an unreachable device is ENDPOINT_UNREACHABLE and is not commanded", async () => {
  const { alexa, controller } = setup({ unreachable: ["ac"] });
  const response = await alexa.handle(fixture("set-target-temperature"));
  assertError(response, "ENDPOINT_UNREACHABLE", "ac");
  assert.equal(response.event.header.correlationToken, fixture("set-target-temperature").directive.header.correlationToken);
  assert.deepEqual(controller.calls, []);
});

test("apply ok:false is never reported as success", async () => {
  const { alexa, controller } = setup({ failing: ["group:left"] });
  const response = await alexa.handle(fixture("set-brightness"));
  assertError(response, "ENDPOINT_UNREACHABLE", "group-left");
  assert.match(response.event.payload.message, /did not confirm/);
  assert.equal(controller.calls.length, 1);
});

test("unknown endpoints, wrong interfaces and malformed directives", async () => {
  const { alexa } = setup();
  assertError(await alexa.handle(withEndpoint(fixture("turn-on"), "kitchen")), "NO_SUCH_ENDPOINT", "kitchen");
  assertError(await alexa.handle(withEndpoint(fixture("turn-on"), "group:left")), "NO_SUCH_ENDPOINT");
  assertError(await alexa.handle(withEndpoint(fixture("set-brightness"), "fan")), "INVALID_DIRECTIVE", "fan");
  assertError(await alexa.handle(withEndpoint(fixture("set-target-temperature"), "tube")), "INVALID_DIRECTIVE", "tube");
  assertError(await alexa.handle(withEndpoint(fixture("turn-on"), "scene-enter")), "INVALID_DIRECTIVE", "scene-enter");
  assertError(await alexa.handle(withPayload(fixture("set-brightness"), { brightness: "high" })), "INVALID_DIRECTIVE");
  const unknown = fixture("turn-on");
  unknown.directive.header.namespace = "Alexa.LockController";
  unknown.directive.header.name = "Lock";
  assertError(await alexa.handle(unknown), "INVALID_DIRECTIVE", "tube");
  assertError(await alexa.handle({}), "INVALID_DIRECTIVE");
});

test("a controller crash becomes INTERNAL_ERROR", async () => {
  const controller = fakeController();
  controller.apply = async () => {
    throw new Error("boom");
  };
  const alexa = createAlexa({ controller, verifyUser: async () => true, log: () => {} });
  assertError(await alexa.handle(fixture("turn-on")), "INTERNAL_ERROR", "tube");
});

// ---------- LWA verifier ----------

test("LWA verifier allows only listed users, caches by token, and fails closed", async () => {
  let clock = 0;
  const seen = [];
  const profiles = { good: "amzn1.account.OWNER", other: "amzn1.account.STRANGER" };
  const fetch = async (url, { headers }) => {
    seen.push([url, headers.authorization]);
    const token = headers.authorization.replace("Bearer ", "");
    if (token === "down") throw new Error("ECONNRESET");
    if (token === "500") return new Response("oops", { status: 500 });
    if (!profiles[token]) return new Response(JSON.stringify({ error: "invalid_token" }), { status: 401 });
    return Response.json({ user_id: profiles[token], name: "Owner" });
  };
  const verify = createLwaVerifier({ allowedUserIds: ["amzn1.account.OWNER"], fetch, now: () => clock });

  assert.equal(await verify("good"), true);
  assert.deepEqual(seen[0], ["https://api.amazon.com/user/profile", "Bearer good"]);
  assert.equal(await verify("good"), true);
  assert.equal(seen.length, 1); // cached
  clock += 3_600_001;
  assert.equal(await verify("good"), true);
  assert.equal(seen.length, 2); // expired after an hour

  assert.equal(await verify("other"), false);
  assert.equal(await verify("revoked"), false);
  assert.equal(await verify("down"), false);
  assert.equal(await verify("500"), false);
  assert.equal(await verify(""), false);
  assert.equal(await verify(undefined), false);
  const closed = createLwaVerifier({ allowedUserIds: [], fetch });
  assert.equal(await closed("good"), false);
});

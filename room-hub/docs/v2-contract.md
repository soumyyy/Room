# room-hub v2 — internal contract

The hub becomes the single authority for every Room device. Alexa, Hermes, the scheduler,
and later the phone app are clients. Every device command is executed on the LAN.

No npm dependencies. Node 22.13+ (friday runs Node 26). ES modules (`.mjs`).

## Modules

| File | Owner | Role |
|---|---|---|
| `src/wiz.mjs` | exists | WiZ UDP bulbs |
| `src/tuya-local.mjs` | new | Tuya LAN protocol 3.3 and 3.5 client: query DPS, set DPS, IR send/learn |
| `src/controller.mjs` | new | Device model: list/read/apply, AC state store, scenes Enter/Leave |
| `src/store.mjs` | new | `node:sqlite` persistence (AC state, restore plan, schedules) |
| `src/scheduler.mjs` | new | Port of the Eclipse room-scheduler, executing through the controller |
| `src/alexa.mjs` | new | Alexa Smart Home directive → controller call → Alexa response |
| `src/hub.mjs` | exists | HTTP routes; `/v1/*` stays byte-compatible for the current phone app |

## Device descriptors (`controller.list()`)

```js
{ id: "left-1", kind: "light", name: "Left Light 1", group: "left" }   // each WiZ bulb
{ id: "group:left", kind: "light", name: "Left Lights", members: ["left-1","left-2"] }
{ id: "group:all", kind: "light", name: "Room Lights", members: [...all bulbs] }
{ id: "tube", kind: "switch", name: "Tube Light", category: "LIGHT" }
{ id: "fan",  kind: "switch", name: "Fan",        category: "FAN" }
{ id: "ac",   kind: "ac",     name: "AC" }
{ id: "scene:enter", kind: "scene", name: "Enter Room" }
{ id: "scene:leave", kind: "scene", name: "Leave Room" }
```

## State shapes (`controller.read(id)` → `{ id, reachable, state, updatedAt }`)

```js
light:  { power: bool, brightness: 10..100, colorTemp: 2200..6500 | null, color: { r, g, b } | null }
switch: { power: bool }
ac:     { power: bool, mode: "cool"|"heat"|"auto"|"dry"|"fan", temp: 16..30, wind: "auto"|"low"|"mid"|"high" }
```

A group light reads as: power = any member on; brightness/colorTemp/color = first member that is on.
AC state is the last commanded state (IR is one-way), persisted; `reachable` reflects the blaster.

## Commands (`controller.apply(id, patch)` → `{ ok, state, error? }`)

`patch` is a partial state of the same shape. Examples:
`apply("group:left", { power: true, brightness: 40 })`, `apply("fan", { power: false })`,
`apply("ac", { temp: 24 })` (implies power on), `apply("ac", { power: false })`.
Relative changes are resolved by the caller from `read()`.

`controller.scene("leave" | "enter")` → `{ ok, results: [{ device, status, error? }] }`.
Leave captures current state of every device into the restore plan (unless already away), then turns
everything off. Enter restores exactly the devices that were on. Partial outcomes are reported per device.

## Tuya LAN client (`src/tuya-local.mjs`)

```js
const dev = createTuyaDevice({ id, ip, localKey, version: "3.5" | "3.3", port = 6668, timeoutMs = 4000 });
await dev.status();              // → { "1": true, "2": false, ... }   (dps map)
await dev.set({ "1": true });    // → dps map reported back by the device
// IR blaster (category wnykq, v3.3):
await dev.irSend(base64Code);    // send a learned code
await dev.irLearn({ timeoutMs }) // → base64Code captured from a physical remote
dev.close();
```

One TCP connection per call (connect, negotiate, act, close): never hold the socket, so the
Smart Life app and the phone app are never locked out. Commands to one device are queued.

Real devices on friday's LAN (keys in `~/room/config/tuya-keys.json`, keyed by device id):
- switchboard `d7b8800e6b70d037dejq2w`, 192.168.29.36, v3.5, DP 1 = tube, DP 2 = fan
- IR blaster  `d7629f91c10f8aaa6dbtaw`, 192.168.29.45, v3.3

## Alexa adapter (`src/alexa.mjs`)

`createAlexa({ controller, verifyUser })` → `{ handle(directiveEnvelope) → responseEnvelope }`.
`verifyUser(bearerToken)` resolves to true only for the owner's Amazon account (LWA profile check,
cached). The Lambda forwards the raw directive to `POST /v2/alexa` with the hub token and returns the
hub's body unchanged.

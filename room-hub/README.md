# Room hub

The authority for every Room device. It runs on **friday**, the laptop in the room
(`ssh friday`), which shares the devices' Wi-Fi, and controls everything over the LAN:

| Device | How | Address |
|---|---|---|
| 4 WiZ bulbs (left/right groups) | WiZ UDP, read back to confirm | `home-control/devices.json` |
| Switchboard: tube light (DP 1), fan (DP 2) | Tuya LAN protocol 3.5 | 192.168.29.36 |
| AC | Tuya IR blaster, LAN protocol 3.3, learned IR codes | 192.168.29.45 |

Tuya cloud is only a fallback: for the switchboard when the LAN fails, and for AC states that
have no learned IR code yet. Without an IoT Core subscription the hub still works on the LAN.

Clients: Alexa (through `room-alexa/`), Hermes on Eclipse, the scheduler built into the hub, and
the phone app (bulb fallback today; device model later).

```
Echo ─▶ Alexa ─▶ room-alexa Lambda (eu-west-1) ─┐
Hermes (Eclipse, over the tailnet) ─────────────┤ HTTPS: Tailscale Funnel / tailnet
iPhone app, widget, Siri ───────────────────────┤ or LAN http://192.168.29.215:8787
                                                ▼
                                   room-hub on friday ──LAN──▶ bulbs, switchboard, IR blaster
```

## Files

| Path | What it is |
|---|---|
| `src/server.mjs` | Entry point. Reads env, `devices.json` and the Tuya keys, builds the drivers. |
| `src/hub.mjs` | HTTP API, scoped bearer tokens, `/v1` bulb routes (unchanged for the app). |
| `src/controller.mjs` | Device model: list/read/apply, AC state, Enter/Leave scenes with restore plan. |
| `src/wiz.mjs` | WiZ UDP client: burst send, read back, retry until confirmed. |
| `src/tuya-local.mjs` | Tuya LAN client (3.3 and 3.5): status, set, IR send and learn. One connection per call. |
| `src/tuya-cloud.mjs` | Tuya cloud fallback. |
| `src/scheduler.mjs` | Schedules and reminders (moved from the Eclipse room-scheduler), with APNs alerts. |
| `src/alexa.mjs` | Alexa Smart Home directives → controller; Login with Amazon owner check. |
| `src/store.mjs` | SQLite (`node:sqlite`): AC state, restore plan, IR codes, schedules. |
| `test/` | End-to-end tests: real HTTP, UDP and TCP against fake bulbs and fake Tuya devices. |
| `hermes/room/` | Hermes skill, installed on Eclipse at `~/.hermes/skills/smart-home/room/`. |
| `scripts/tuya-probe.mjs` | Checks the Tuya devices from friday without changing them. |
| `docs/v2-contract.md` | Device descriptors, state shapes and module contracts. |
| `deploy/` | `deploy.sh`, systemd user unit, server README. |

No npm dependencies. Node 22.13 or newer (friday runs Node 26).

## API

Every route except `/healthz` needs `Authorization: Bearer <token>`. Tokens are scoped:

| Token (in `~/room/config/hub.env`) | Reaches |
|---|---|
| `ROOM_HUB_TOKEN` | everything |
| `ROOM_SCHEDULER_TOKEN` | scheduler routes (the phone app's schedules) |
| `ROOM_HUB_AGENT_TOKEN` | devices, scenes, schedules (Hermes) |
| `ROOM_HUB_ALEXA_TOKEN` | `/v2/alexa` only (the Lambda) |

| Route | Purpose |
|---|---|
| `GET /v2/devices` | Every device with its last known state. |
| `GET /v2/devices/:id` | Read one device now. |
| `POST /v2/devices/:id` | Apply a partial state: `{"power":false}`, `{"brightness":30}`, `{"temp":24}`. |
| `POST /v2/scenes/leave` · `/enter` | Leave saves what is on and turns everything off; Enter restores exactly that. |
| `GET /v2/ir` · `POST /v2/ir/learn {key}` · `POST /v2/ir/send {key}` | AC IR codes. Keys: `off`, `<mode>-<temp>-<wind>`. |
| `POST /v2/alexa` | Alexa directive in, Alexa response out. |
| `GET/POST /v1/schedules`, `PATCH/DELETE /v1/schedules/:id`, `POST /v1/schedules/:id/retry` | Scheduler. |
| `PUT /v1/push-tokens`, `PUT /v1/scene-state`, `GET /health` | Scheduler (phone compatibility). |
| `GET /v1/status`, `GET/POST /v1/lights` | Original bulb API used by the phone's fallback. |

Device ids: `left-1 left-2 right-1 right-2 group:left group:right group:all tube fan ac`.
Light state `{power, brightness 10–100, colorTemp 2200–6500, color {r,g,b}}`; AC state
`{power, mode cool|heat|auto|dry|fan, temp 16–30, wind auto|low|mid|high}`. The AC state is
what the hub last sent (IR is one-way).

## Teaching the hub the AC remote

Each IR code carries the whole AC state, so each setting you use is one code:

```sh
# on friday, with the AC remote pointed at the blaster
curl -H "Authorization: Bearer $ROOM_HUB_TOKEN" -d '{"key":"cool-24-auto"}' localhost:8787/v2/ir/learn
# set the remote to cool, 24, fan auto, press power within 20 s
```

Until a state has a code, the hub sends it through Tuya cloud.

## Develop and deploy

```sh
cd room-hub
npm test                 # e2e tests, about 10 s
deploy/deploy.sh         # tests, copy to friday, restart
```

Server-side config lives in `~/room/config/` on friday and is never copied by deploy:
`hub.env` (tokens, cloud fallback, APNs), `tuya-keys.json` (Tuya local keys), `apns.p8`.

When a device's IP changes, edit `home-control/devices.json` and redeploy. Better: reserve
the addresses in the router. If a Tuya device is removed or re-paired in Smart Life, its local
key changes; fetch the new key from Tuya cloud into `tuya-keys.json`.

## Operate

```sh
ssh friday
systemctl --user status room-hub
journalctl --user -u room-hub -f        # one line per command, with its source (alexa, hermes, schedule…)
```

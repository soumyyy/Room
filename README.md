# Room

Controls one room: four WiZ bulbs, a Tuya switchboard (tube light, fan) and an AC through a
Tuya IR blaster. Everything is controlled over the home LAN by the hub on friday. The cloud
is only a fallback.

| Folder | What | Runs on |
|---|---|---|
| [`room-hub/`](room-hub/README.md) | The authority: device model, scenes, scheduler, Alexa adapter, Hermes skill | friday (always on, in the room) |
| [`room-alexa/`](room-alexa/README.md) | Alexa Smart Home skill "Room": a Lambda that forwards to the hub | AWS Lambda, eu-west-1 |
| [`home-control/`](home-control/README.md) | iPhone/Android app (Expo), widgets, Control Center, Siri. Also `devices.json`, the device inventory | iPhone |
| [`room-widget-mac/`](room-widget-mac/README.md) | macOS widget: Enter/Leave | Mac |
| [`room-desktop/`](room-desktop/README.md) | macOS Electron app | Mac |
| [`tasks/`](tasks/) | `todo.md` (plans and status), `lessons.md` (read before working here) | |

```
Echo ─▶ Alexa ─▶ room-alexa Lambda ─┐
Hermes (Eclipse) ───────────────────┤
iPhone app / widget / Siri ─────────┤──▶ room-hub on friday ──LAN──▶ bulbs, switchboard, IR blaster
Scheduler (inside the hub) ─────────┘
```

Secrets are never in git: `home-control/secrets.json` on the Mac (generator input for the app),
`~/room/config/` on friday (hub tokens, Tuya local keys, APNs key).

---
name: room
description: "Control Soumya's room: four WiZ lights (left/right groups), tube light, fan, AC, Enter/Leave Room scenes, and timed schedules. Use for any request about lights, fan, AC, temperature, or the room."
tags: [smart-home, lights, ac, schedules]
---

# Room

Everything goes through the Room hub on `friday` (the laptop in the room), which controls the
devices over the home LAN. Script: `~/.hermes/skills/smart-home/room/scripts/room.sh`.

## Devices

| id | what | patch fields |
|---|---|---|
| `group:all`, `group:left`, `group:right` | lights (all / left pair / right pair) | `power`, `brightness` 10–100, `colorTemp` 2200–6500 K, `color` `{r,g,b}` |
| `left-1`, `left-2`, `right-1`, `right-2` | single bulbs | same as above |
| `tube` | tube light | `power` |
| `fan` | ceiling fan | `power` |
| `ac` | air conditioner (IR, one-way) | `power`, `temp` 16–30, `mode` cool/heat/auto/dry/fan, `wind` auto/low/mid/high |

Setting `brightness`, `colorTemp`, `temp`, `mode` or `wind` also turns the device on.

```bash
R=~/.hermes/skills/smart-home/room/scripts/room.sh
$R devices                                   # state of everything
$R set group:all '{"power":true,"brightness":30,"colorTemp":2700}'
$R set fan '{"power":false}'
$R set ac '{"temp":24}'
$R scene leave                               # saves what is on, turns everything off
$R scene enter                               # restores exactly what was on before Leave
$R schedule acOff 2026-12-01T06:00:00+05:30  # actions: acOn acOff fanOn fanOff tubeOn tubeOff lightsOn lightsOff enter leave
$R schedules
$R cancel <id>
```

## Rules

- Each reply has `ok`. Only say a device changed when `ok` is true; otherwise report `error` as is.
- The AC is infrared: its state is what the hub last sent, not a reading from the AC.
- "In 2 hours" → compute an absolute time in Asia/Kolkata and confirm it back to the user.
- Never touch IR learning, tokens or the hub config; those are for Soumya to do on purpose.

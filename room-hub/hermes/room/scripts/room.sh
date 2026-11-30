#!/usr/bin/env bash
# Room hub client for Hermes. Reads URL and token from ~/.hermes/credentials/room/hub.env.
#   room.sh devices                      every device and its last known state
#   room.sh get <id>                     read one device now
#   room.sh set <id> '<json patch>'      e.g. set fan '{"power":false}'   set ac '{"temp":24}'
#   room.sh scene enter|leave
#   room.sh schedules                    list schedules
#   room.sh schedule <action> <ISO time> [daily|weekdays]   e.g. schedule acOff 2026-12-01T06:00:00+05:30
#   room.sh cancel <scheduleId>
set -euo pipefail
source "${ROOM_HUB_ENV:-$HOME/.hermes/credentials/room/hub.env}"
# Over the tailnet when ROOM_HUB_TAILNET_IP is set (private, no Funnel relay).
resolve=()
[ -n "${ROOM_HUB_TAILNET_IP:-}" ] && resolve=(--resolve "${ROOM_HUB_URL#https://}:443:$ROOM_HUB_TAILNET_IP")
api() { curl -fsS --max-time 20 "${resolve[@]}" -H "Authorization: Bearer $ROOM_HUB_TOKEN" -H "X-Room-Source: hermes" -H "content-type: application/json" "$@"; }
case "${1:-}" in
  devices)   api "$ROOM_HUB_URL/v2/devices" ;;
  get)       api "$ROOM_HUB_URL/v2/devices/$2" ;;
  set)       api -X POST "$ROOM_HUB_URL/v2/devices/$2" -d "$3" ;;
  scene)     api -X POST "$ROOM_HUB_URL/v2/scenes/$2" ;;
  schedules) api "$ROOM_HUB_URL/v1/schedules" ;;
  schedule)
    body=$(printf '{"requestId":"hermes-%s","action":"%s","runAt":"%s","timeZone":"Asia/Kolkata","recurrence":"%s"}' \
      "$(cat /proc/sys/kernel/random/uuid)" "$2" "$3" "${4:-none}")
    api -X POST "$ROOM_HUB_URL/v1/schedules" -d "$body" ;;
  cancel)    api -X DELETE "$ROOM_HUB_URL/v1/schedules/$2" ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
echo

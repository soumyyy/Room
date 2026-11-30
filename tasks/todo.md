# Hub v2: Alexa, Hermes, LAN control for everything (2026-11-30)

The hub on friday is now the authority for every device. Alexa and Hermes go through it; the
scheduler moved into it from Eclipse. Docs: `room-hub/README.md`, `room-alexa/README.md`.

- [x] Device model, store and Enter/Leave scenes in the hub (restore plan now includes bulbs)
- [x] Tuya LAN client: switchboard over protocol 3.5, IR blaster over 3.3; cloud only as fallback
- [x] Scheduler moved into the hub (same API and token as the Eclipse service); push via APNs
- [x] Alexa Smart Home skill "Room" (dev, account-linked to the owner only): lights, groups, tube,
      fan, AC thermostat and fan speed, Enter/Leave scenes. Verified by voice
- [x] Hermes `room` skill on Eclipse with its own scoped token, over the tailnet
- [x] App's scheduler points at the hub (`secrets.json` scheduler.url); Release build installed
      on the iPhone, push token registered on friday; `room-scheduler` on Eclipse stopped and disabled
- [ ] Learn the AC IR codes for the settings in use; then the AC needs no cloud (skipped for now:
      the AC goes through the Tuya cloud fallback until then)
- [x] Removed WiZ and Smart Life skills/devices from Alexa; never re-pair devices in Smart Life
- [ ] Alexa ChangeReports (AcceptGrant token exchange) so phone changes show in the Alexa app
- [ ] App: hub-first for every device, then drop Tuya cloud keys from the phone build
- [x] "Alexa, ask friday assistant …": custom skill to Hermes, in its own repo
      `~/Developer/eclipse-alexa` (see its README and tasks/lessons.md)
- [ ] Fast lane for simple questions: Hermes needs 3–6 s per turn, so most answers go to Telegram
- [ ] Move the hub to a Raspberry Pi (Node runs unchanged; an ESP32 would need a rewrite)

---

# Room hub on friday — second line of defence (2026-11-22)

friday (old laptop, always on, `ssh friday`, 192.168.29.215, Tailscale) shares the bulbs' Wi-Fi.
Probe from it: all four bulbs answered 5/5 getPilot. Code in `room-hub/`, deployed to `~/room/` on the
server; `room-hub/README.md` and `~/room/README.md` map every file.

- [x] 1 · room-hub service: WiZ UDP with read-back confirmation, token auth, bulb probe every minute,
      systemd user unit, deploy script, e2e tests (real HTTP + UDP, fake bulbs)
- [x] 2 · Reachable on LAN (`http://192.168.29.215:8787`, ufw allows 192.168.29.0/24 only) and away
      (`https://friday.tail3236bf.ts.net`, Tailscale Funnel). Both verified with and without token
- [x] 3 · Phone fallback: widget/Siri/Control Center (`WiZClient.swift`) and app (`app/wizClient.ts`)
      hand unconfirmed bulbs to the hub; phone budget 4.5 s → 2.5 s when the hub is configured.
      Diagnostics gets a "room hub" entry per fallback. Swift e2e test runs the real hub process
- [ ] 4 · On device: a light tap that the phone misses shows "Hub retried …" with no error in Diagnostics
- [ ] 5 · Router: reserve 192.168.29.215 (friday) and the four bulb addresses
- [ ] 6 · Fan/tube via Tuya LAN protocol on the hub, so an expired IoT Core trial or internet outage
      no longer stops them
- [ ] 7 · Scheduler on Eclipse calls the hub for bulb steps of scheduled Enter/Leave
- [ ] 8 · Watchdog push: bulb unreachable for N minutes; Tuya "subscription has expired"

# Siri opens Home instead of Room (2026-11-22)

- Cause: iOS 27 routes "Turn …" light/AC requests to Apple Home. App-name-first phrases still
  reach Room (verified by voice: "Room AC off", "Room fan off", "Room tubelight off", "Enter Room")
- [x] Added "Room lights on/off", "Room <group> lights on/off", "Room tube light/tube on/off" (build 4)
- [x] Dev build bundle and display name "Room Dev"; old Room (Dev) removed from the phone
- [ ] Voice-test "Room lights off" and "Room left lights off" on build 4

---

# Room 1.3 — reliability, Siri, Alexa (planned 2026-11-12)

Constraints: no always-on hub, no HomePod/Apple TV, no Echo yet. Siri phrases keep the app name
("Set Room to 24 degrees") — accepted. Alexa comes later, cloud-to-cloud, through the Alexa iPhone app.

Reported failures: AC temperature taps sometimes do nothing; displayed state is sometimes wrong.
Cause (from code, not yet reproduced): temperature sends one IR command per tap with no debounce
(`app/useRoomController.ts` `stepTemperature`), unlike mode/wind (600 ms). IR is one-way, so a missed
code leaves the shown state wrong until the next command.

## Phase 1 — new build

- [x] 0 · Finish, test and commit the in-flight 1.3.0 changes (26 staged/unstaged files) — 63afa22
- [x] 1 · AC: debounce temperature like mode/wind; one command per burst of taps (`stageAc`)
- [x] 2 · AC: at least ~1 s between IR commands, across app, widget and Siri — app: `AC_COMMAND_GAP_MS`;
      native: `RoomConfig.acCommandGap`, measured from the shared snapshot's `commandedAt["ac"]`
- [x] 3 · AC: "Resend" — app: long-press the temperature. Widget "On" and Siri "Turn AC on in Room"
      already re-send the full scene (power forced on), so no new App Shortcut (Apple caps them at 10)
- [x] 4 · Diagnostics: shared action log (`RoomActionLog`, App Group `room-actions.json`, 150 entries).
      App, widget/Siri and each failed scene step write to it; an entry with no duration = process
      killed mid-action. Long-press Enter/Leave (0.8 s) opens it; Share exports it as text
- [ ] 5 · Widget: run intents in the app process (LiveActivityIntent) — DEFERRED until the log shows
      "never finished" widget entries: it would boot React Native in the background on every tap
- [x] 6 · Widget: persist the Tuya token in the App Group so cold processes skip the token call
- [x] 7 · Widget: draw a snapshot written in the last 60 s as-is; otherwise refresh capped at 4 s;
      `.invalidatableContent()` dims values from tap until reload
- [x] 8 · N/A: the widget has no temperature buttons; spacing (item 2) covers repeated AC on/off
- [-] 9 · Bulbs: rediscover by MAC — DROPPED (user, 2026-11-12)
- [x] 10 · Control Center controls (2026-11-15, revived): Room (in/away), AC, Lights, Fan, Tube
      switches in `RoomWidgetExtension/RoomControls.swift`; read the shared snapshot, reload with the
      widget. Not yet tried on device
- [x] 12 · Redesign the small widget — option A, four equal switches (AC, Lights, Fan, Tube);
      Enter/Leave stay on the medium widget and Siri
- [ ] 11 · Siri: verify "Set Room to 24 degrees" and other phrases by voice on device; clear dialogs
- [x] 13 · Widget lights (2026-11-15, 7737656): log showed every widget failure was a WiZ bulb not
      confirming or "Host is down". Burst sends, short readback retries, 4.5 s budget; unconfirmed bulbs
      drawn as requested; per-device ⚠ on tiles (`RoomSnapshot.failedAt`)
- [x] 14 · Siri (7737656): fan/tube/AC on-off shortcuts, temperature synonyms + number prompt, one
      "Set Room lights to …" for brightness and colour; spoken replies. Intents now iOS 17
- [x] 15 · Leave Room while already away turns things off again and keeps the restore plan (7737656)
- [x] 16 · Colour presets tuned by eye on the bulbs (98bd553); icon (b7107e0); symbols (484b5c1)
- [ ] 17 · On device: widget light taps after the phone sleeps; check the Diagnostics log for
      "did not confirm" entries dropping off
- [ ] 18 · Bulb .116 (right-1) has the weakest signal (-70 dBm): DHCP reservation / coverage

## Alexa — later, no code

- [ ] Link Smart Life skill (AC + switchboard) and WiZ skill (bulbs) in the Alexa app
- [ ] Routines "Enter Room" / "Leave Room" (fixed values; no restore of previous state)
- [ ] Custom Alexa skill only if Smart Life handles the IR AC badly (cloud can't reach the bulbs)

---

# Room — iOS widget + Expo fixes

Scope: audit findings 2–5 from the 2026-09-03 audit, plus a widget redesign.

## Done

- [x] **2 · Widget could not reach the lights.** Added `NSLocalNetworkUsageDescription` to
      `ios/RoomWidgetConfig/RoomWidgetInfo.plist`. The extension sends UDP to 192.168.29.x but only the
      main app declared the usage string; extensions need it in their own plist or the sends are denied
      silently while the cloud-backed AC actions keep working.
- [x] **3 · Widget intent hung forever off Wi-Fi.** `WiZClient.send` handled only `.ready`/`.failed`, so
      `.waiting(ENETUNREACH)` stranded the continuation. Now handles `.waiting`/`.cancelled`, adds a 2 s
      deadline (`RoomConfig.wizSendTimeout`), and guards resume with a lock. Also made `apply` tolerant:
      one unreachable bulb no longer fails the whole action.
- [x] **4 · Siri phrases never registered.** `RoomIntents.swift` compiled only into the widget target, but
      `AppShortcutsProvider` has to live in the app. Added the five shared Swift files to the app target's
      sources phase and gated the intents with `@available(iOS 16.0, *)` so the app's 15.1 deployment
      target still builds.
- [x] **5 · "Leave Room" deadened the whole UI.** Removed the invisible `absoluteFillObject` Pressable in
      `AppScreen.tsx` that swallowed every tap while out of the room, plus its style.
- [x] **Widget redesign — direction A shipped.** Rewrote `RoomWidget.swift`: scenes take the top third and
      the only colour, AC and Lights become named rows with a segmented On/Off. Two accents only, mapped
      to the physical domains (amber = WiZ, cyan = AC).
- [x] **Split the shortcuts provider.** Fix 4 put `RoomIntents.swift` — provider included — into both
      targets, so app and extension each registered 6 App Shortcuts claiming the same phrases. Moved
      `RoomShortcutsProvider` to `RoomWidgetShared/RoomShortcuts.swift`, app target only. Verified:
      `Room.app` 6 shortcuts / 6 actions, `RoomWidgets.appex` 0 shortcuts / 6 actions.
- [x] **Colour sheet filter + swatch accuracy.** Replaced the dead `ring`/`angle` radial-dial fields with
      `kind: 'white' | 'color'`, so all 11 colours render instead of 8 and the 3 unreachable pastels appear.
      Corrected the three white swatches to the sRGB renderings of the temperatures they actually send
      (2700 K `#ffa757`, 4200 K `#ffd3af`, 6500 K `#fffefa` — each was about one step too cool). Pastels now
      drive the bulb's white LED for the shared component and RGB for the residual chroma. Padded the short
      final palette row so `flex: 1` tiles keep an even width. Deleted `getColorNodePosition` and the five
      geometry constants it was the only reader of.
- [x] Prototypes published: https://claude.ai/code/artifact/ae0388bd-d419-40b7-80ac-3ffdbd935350

## Done — Siri control (AC temperature + lights)

Constraint that shapes it: App Shortcut phrases can only interpolate `AppEnum`/`AppEntity` parameters,
not a bare `Int`. Spoken values therefore need enums; the Shortcuts app can still take free `Int` input.

- [x] `TuyaClient.fetchACScene()` — GET `ac/status`, with a `LooseInt` decoder because Tuya returns these
      fields as numbers on some remotes and numeric strings on others; same field precedence as app/tuya.ts
- [x] `RoomController.amendScene` — read, edit one field, send the whole scene back, forcing power on
- [x] 7 `AppEnum`s: `ACTemperature` (16–30), `ACModeOption`, `FanSpeedOption`, `LightGroup`,
      `TemperatureShift`, `BrightnessStep`, `LightColorOption` (all 14 presets)
- [x] 6 new intents: `SetACTemperature`, `AdjustACTemperature`, `SetACMode`, `SetFanSpeed`,
      `SetLightBrightness`, `SetLightColor`; `LightsOn`/`LightsOff` gained a `LightGroup` parameter
- [x] `BulbConfig.group` + `RoomConfig.bulbs(inGroup:)` mirroring BULB_GROUPS
- [x] 10 spoken shortcuts (Apple's recommended ceiling). `SetACMode`/`SetFanSpeed` are intentionally not
      spoken shortcuts — still available in the Shortcuts app
- [ ] Decide the `seafoam`/`lavender`/`blush` question: expose them in the app's colour sheet, or cut them,
      — RESOLVED: filter fixed, all 14 presets reachable, so a `LightColor` enum can expose the same set

Verified from the built bundle: `Room.app` carries 10 autoShortcuts, 12 actions, 7 enums; the extension
carries 0 shortcuts but all 12 actions, so widget buttons still run in-process. Both targets build.

Still unverified: no Siri phrase has been spoken, and no Tuya `ac/status` response has been parsed against
the real remote — `LooseInt` and the field precedence are modelled on app/tuya.ts, not on a captured
response.

## Done — App Group + snapshot

- [x] `com.apple.security.application-groups` = `group.org.name.homecontrol` on both targets.
      `homecontrol/Room.entitlements` was an empty `<dict/>`; the widget had no entitlements file at all,
      so `RoomWidgetConfig/RoomWidgets.entitlements` is new and `CODE_SIGN_ENTITLEMENTS` is wired into both
      widget build configs.
- [x] `RoomSnapshot` — AC scene plus per-group light state, every field optional-by-absence so a room we
      have never observed reports `nil` rather than `false`.
- [x] `RoomSnapshotStore` — synchronous shared-container read/write with a lock around read-modify-write.
      Dropped an `isAvailable` check I first wrote: `UserDefaults(suiteName:)` returns a usable object even
      without the entitlement, so it could never have detected a missing App Group. An absent `updatedAt`
      is the honest signal.
- [x] `RoomController.record` after every successful mutation — 10 call sites, including `acStatus()`, so a
      read refreshes the widget too.
- [x] Widget reads it: entry carries the snapshot, timeline is `.after(15 min)` instead of `.never`, and the
      device rows now light the segment that reflects reality. Unknown lights neither segment.
- [x] 28 assertions over the snapshot, group resolution, scene clamping, store round-trip and presets,
      compiled and run natively — all pass.

## Done — native bridge + foreground refresh

- [x] `RoomSnapshotBridge` (Swift + `.m` via `RCT_EXTERN_MODULE`), app target only. Exposes `recordAC` and
      `recordLights`, and calls `reloadTimelines` — from the foreground app that reload is immediate and is
      not charged against the widget's refresh budget.
- [x] `app/roomSnapshot.ts` — every call guarded and swallowing errors, since a stale widget must never be
      able to break the app. Absent on Android and in Expo Go.
- [x] Wired into the three choke points in `AppScreen.tsx`: `loadStatus`, `submitAcScene` (both the
      confirmed and fallback branches) and `runGroupCommand`. `applyPreset` passes its `presetId` through a
      new optional argument.
- [x] Foreground refresh via `AppState` — audit finding 7. Without it the app would show whatever it last
      rendered and send those stale values back after any Siri or widget change.

Note: file references for the bridge needed `name` + `path = homecontrol/...` because the `homecontrol`
PBXGroup is virtual — its children carry the full relative path. A bare `path` made Xcode look in `ios/`.

## Verified since

- [x] Room's JS bundles cleanly with all the new code — served on a spare port and grepped:
      `RoomSnapshotBridge`, `recordLights`, `Seafoam`, `Warm White` and the bulb IPs all present.

- [x] App Group is live on both App IDs. Decoded from the team provisioning profiles Xcode fetched:
      `org.name.homecontrol` and `org.name.homecontrol.widgets` both carry
      `com.apple.security.application-groups = ['group.org.name.homecontrol']`. Step 01 is done.

## Done — direction C tiles

- [x] Widget rebuilt as the Live Grid: one tile per device showing its current reading, tapping toggles it.
      Four controls instead of six, because a tile that shows state needs no separate "off" twin.
- [x] `DeviceReading` lives in `RoomSnapshot`, not the view — it is domain logic, and putting it there made
      it testable natively. `unknown` / `off` / `on(value)` are three distinct cases: a fresh install shows
      an em dash rather than claiming the AC is off.
- [x] The tile picks its intent from state — lit tiles carry the Off intent, dark ones the On intent, and an
      unobserved tile offers On, which is the useful guess when we cannot know.
- [x] 37 assertions pass (28 snapshot/config + 9 tile readings). Both simulator and device SDKs build.

## Done — smaller audit findings + widget refresh

- [x] Finding 6: colour is now stored per real group id. Choosing on the combined tile wrote under `'all'`,
      which nothing read back, so the dot never changed — and the per-group sheets went stale too. With
      `'all'` open, a chip highlights only when every group agrees.
- [x] Finding 8: `toggleGroupPower` no longer pays for a status round trip before every tap. It uses what
      we already know and only reads when nothing has been observed yet; every command merges fresh
      statuses back in, so local state stays current.
- [x] 14 unused style keys removed (`AppScreen.tsx` 2045 → 1995 lines).
- [x] `UIUserInterfaceStyle` Light → Dark; the whole UI is black and system surfaces were rendering light.
- [x] `ITSAppUsesNonExemptEncryption: false` so App Store submission stops asking.
- [x] Toast no longer names `app/config.ts` at the user.
- [x] **Widget refresh.** `getTimeline` only re-rendered the stored snapshot, so the physical AC remote or
      the WiZ app left the tile wrong forever. `WiZClient.readGroupStates` adds a `getPilot` receive path
      and `RoomController.refresh()` folds both sources in. Each leg is independently optional — Tuya works
      on cellular, bulbs only on Wi-Fi — and anything that does not answer keeps its previous value, so a
      refresh can improve the snapshot but never degrade it. Tuya requests bounded to 6s (URLSession
      defaults to 60, longer than a widget refresh lives).
- [x] 43 assertions pass (28 snapshot/config + 9 readings + 6 aggregation).

## Done — dependency pass

- [x] Finding 9: `paddingTop: 54` guessed at one device — it overshot an SE's 20pt status bar and tucked
      content under a 59pt Dynamic Island. Now `insets.top + 8` via `react-native-safe-area-context`, with
      `SafeAreaProvider` added in `App.js` and `insets.bottom` on the scroll content so the last tile clears
      the home indicator.
- [x] Removed `react-native-tcp-socket` — confirmed unused (react-native-udp bundles its own buffer/events).
      Podfile.lock down one pod; verified the bundle has zero references to it.

## Done — one home for the Tuya credentials

- [x] `secrets.json` (untracked) + `scripts/gen-secrets.mjs` emit the four consumers; all generated files
      and the source are gitignored. No tracked file contains the secret any more.
- [x] Env vars win over the file, so EAS works without the untracked file — needs `eas secret:create` for
      `ROOM_TUYA_*` before the next cloud build.
- [x] Missing values warn and emit empty strings rather than breaking the build. `isTuyaConfigured()` now
      tests for non-empty instead of a `YOUR_` placeholder that no longer existed.
- [x] `RoomSecrets.swift` added to both iOS targets and both mac targets.

Note: `room-widget-mac` does not compile, and did not before this change — `RoomController.swift`
references a `RoomStateStore` that does not exist in that project, plus two type errors in its
`TuyaClient`. Verified by building the pre-change state. Its secrets wiring is consistent with the others
but could not be validated by a build.

## Done — AppScreen split + TypeScript tests

- [x] `AppScreen.tsx` 1998 → 1041 lines. Pulled out `roomDomain.ts` (types, constants, pure functions),
      `styles.ts` and `components/BrightnessSlider.tsx`.
- [x] `roomDomain.ts` imports nothing from react-native — that is the point, and it is what makes the
      screen's decisions testable at all.
- [x] 15 TypeScript assertions via `node --test`, wired into `npm test`. They compile to CommonJS in a temp
      dir because Node's ESM resolver will not follow the extensionless imports the app source uses;
      contorting app imports for the tests would have been the wrong trade.
- [x] Suite is now: tsc, 15 TS assertions, native wiring check, 49 Swift assertions.

## Verified — widget matches direction C

Checked the shipped `RoomWidget.swift` against the published Live Grid spec rather than assuming:
small is header + two device tiles + an Enter/Leave row; medium is a 122pt scene column beside the two
tiles; tiles carry name and glyph on top with the value below; scenes stay neutral so the only colour on
the canvas is device state. Type sizes, radii and the 122pt column all match the prototype.

One deliberate addition beyond the prototype: the prototype only drew on and off, while the shipped tile
has a third state — an em dash when nothing has been recorded yet.
## Done — Expo SDK 55 (branch `expo-55`)

Latest Expo is 57.0.19 (55.0.31 / 56.0.21 also stable). Went to 55 rather than straight to 57: SDK 55 is
where the old architecture is *removed*, and `react-native-udp@4.1.7` — which every light runs through —
was last published January 2023, has no `codegenConfig` and no new-arch hooks in its podspec. Taking that
cliff on its own makes any breakage attributable.

- [x] expo 54.0.33 → ^55.0.0, RN 0.81.5 → 0.83.10, React 19.1.0 → 19.2.0
- [x] New Architecture enabled in `app.json`, `Podfile.properties.json` and `Info.plist`
- [x] `AppDelegate.swift`: imports made `internal` to match Expo's generated `ExpoModulesProvider.swift`,
      which forced the class to internal too; removed the stale `bindReactNativeFactory(factory)` call that
      SDK 55 dropped
- [x] Simulator and device SDKs build; 49/49 assertions pass; JS bundles (765 modules)

**RESOLVED on device (2026-09-03, iPhone 17): react-native-udp works through the TurboModule interop
layer.** The lights respond on SDK 55 with the New Architecture enabled, which was the entire risk of this
upgrade. Merged to main.

SDK 56 and 57 exist and are mechanical from here, but are deliberately not being chased — the app is where
it should be.

## Remaining — direction C (chosen)

- [ ] `TuyaClient.fetchACStatus()` + a `getPilot` receive path in `WiZClient`
- [ ] Read-after-write inside each intent's `perform()`: send, re-read the device, write the snapshot,
      return — this is the only moment the extension is genuinely alive, so it's where accuracy comes from
- [ ] `reloadAllTimelines()` from the app whenever `AppScreen.tsx` commits a change (immediate, unbudgeted)
- [ ] Real `TimelineProvider` replacing the single `.never` entry
- [ ] Refresh `AppScreen.tsx` on foreground — it loads status once on mount, so a Siri or widget change
      leaves the app showing stale numbers it will happily send back (audit finding 7)
- [ ] Verify on a real Home Screen, and the phrases with Siri *(needs a device)*

## Review

Verified by build, not by assertion: `xcodebuild -target RoomWidgets` and
`xcodebuild -workspace homecontrol.xcworkspace -scheme homecontrol` both succeed, and
`Room.app/Metadata.appintents/extract.actionsdata` now contains all six intents — proof fix 4 landed,
since that file did not exist before. `tsc --noEmit` clean.

Needs a device check: the pastel presets now send WiZ's `c`/`w` white-LED channels alongside RGB. That is
how an RGBCW bulb produces a desaturated colour, and every swatch reconstructs exactly from its params, but
I could not confirm the firmware honours those keys. If Seafoam/Lavender/Blush come out wrong, reverting is
one edit — drop `c`/`w` and restore the plain `r`/`g`/`b` triples. Worst case is three presets that were
unreachable before looking wrong.

CONFIRMED ON DEVICE (2026-09-03, iPhone 17): the widget renders and its tiles show live state; the lights
respond, so the widget's local-network fix works; the App Group is live in both directions; and cold start
is visibly faster since the splash stopped waiting on the network.

Two bugs that only hardware found, both now fixed: WidgetKit's own content margins shrank the layout and
truncated "Lights", and `recordLights` declared a nullable NSNumber, which React Native rejects — null is
what a plain on/off toggle sends, so it would have written a brightness of 10 that nobody chose.

Superseded, kept for the record: nothing has been run on a device or simulator Home Screen. Widget rendering, whether the
intents actually fire, and whether fix 2 truly unblocks the UDP sends are all unconfirmed until installed.

Left undone deliberately: audit findings 1 (Tuya client secret committed and shipped in the IPA — needs a
key rotation and a signing proxy), 6–9, and the cleanup list.

## Open

- [ ] Create four DHCP reservations using the MACs in `home-control/README.md`. `npm run bulbs`
      currently confirms every bulb at its configured address.
- [ ] `eas secret:create` for the five `ROOM_TUYA_*` vars before the next cloud build — without them the
      build succeeds and ships unconfigured.
- [ ] CI: 71 assertions and a native-wiring guard exist, and nothing runs them on push.
- [ ] Desktop and phone disagree on light presets (21 vs 15, different names).
- [ ] A Siri phrase, and whether Seafoam/Lavender/Blush read as pastel rather than oversaturated.

## Switchboard node — tube light + fan (app only)

- [x] `devices.json` `node` -> `gen-secrets.mjs` -> `config.generated.ts` `NODE_GENERATED`
- [x] `roomDomain.ts`: `NodeState`, `mergeNodeStatus`, `nodeCommands`, `isNodeConfigured` (+5 tests)
- [x] `tuya.ts`: `getNodeDevice` (`GET /v1.0/devices/{id}`), `sendNodeCommands` (`POST .../commands`)
- [x] `AppScreen.tsx`: Fan row under the AC controls, Tube light tile in Lights (both modes), boot and
      foreground refresh, optimistic toggle with revert
- [x] Enter/Leave Room: leave switches off whichever of tube/fan were on in one command; enter restores those
- [ ] Widget, Siri, desktop and mac widget (deferred by request)
- [ ] Not verified on a device or simulator: the screen layout and the Enter/Leave button itself

### Review
`npm test` passes (typecheck, 27 domain, 49 Swift). The real client code was run against the node:
status read, fan flipped, read back, restored. The master Lights toggle stays WiZ-only.
The saved room state is still in memory only, so a killed app restores nothing on Enter Room.

## Room screen redesign (built)

- [x] Tokens (`app/theme.ts`) and presentational parts (`app/components/RoomUi.tsx`)
- [x] Domain: `nextMode`, `nextWind`, `cyclePosition`, `presetForTemp`, `mixHex`, `lightPanel`,
      `combinedColorId` (+9 tests); Airflow label is now "Medium"
- [x] Screen: power, temperature with hanging degree sign, Ice/Day/Night with temperatures, Mode and
      Airflow cycle buttons (one command 0.6 s after the last tap), Fan and Tube, tinted Lights panel,
      separated Left/Right panels, Leave/Enter room; fills any screen height without scrolling
- [x] iOS 27 launch crash fixed (UIScene), `Room (Dev)` build, packager address for device builds
- [ ] Look at it on the phone and adjust spacing
- [x] Persist the saved room state so Enter room survives an app restart (App Group key `roomAwayState`,
      `readAway`/`saveAway` on `RoomSnapshotBridge`, parsed defensively by `parseAwayState`)
- [ ] Restyle the colour sheet to match
- [ ] Widget, Siri and the desktop app

### Enter / Leave room audit
- Leave now flushes a pending Mode/Airflow change first (it used to fire after leaving and turn the AC back on),
  reads the AC from `acRef` rather than a stale render, and saves the away state *before* switching anything off.
- Enter restores only what was on, then clears the saved state.
- Reopening the app while out restores "away" and what to bring back.
- Enter room is a sand tint like the lit tiles; wine is gone from the app.

## Medium widget: Fan and Tube (built, on device)

- [x] Layout: Enter over Leave | AC over Fan (equal halves, so Fan is exactly Leave's height) |
      tall Lights over a thin Tube bar with the app's vertical rounded-bar icon
- [x] Data: `NodeState` in the snapshot (optional, so old files load), `RoomConfig.nodeCommands`,
      `NodeState(online:datapoints:)`, `TuyaClient.fetchNode/sendNodeCommands`, `RoomController.setFan/setTube`
- [x] Intents: `FanOn/Off`, `TubeOn/Off`; Leave also switches the switchboard off (non-fatal if it is offline)
- [x] App records fan/tube into the shared snapshot (`RoomSnapshotBridge.recordNode`)
- [x] Medium corners 10 (was 15) on every button incl. Enter/Leave; medium text a little smaller
- [ ] Small widget and the Mac widget still show AC + Lights only
- [ ] Enter (widget) does not touch fan/tube: it has no saved state to restore

## Manrope
- [x] `app/fonts.ts` maps each style's fontWeight to a per-weight file; applied to all three style sheets;
      `App.js` holds the first frame until fonts load. The widget still uses the system font.

## AC does not start after Enter room (open)
Trace shows the app sends `{power:1,...}` and the cloud accepts and reports power 1, so the app side is
correct; the infrared signal is what fails. Needs an observation from the user (see chat).

# World Pins (web client) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The DreamWeave web client shows the server's pins as coloured light beams, radar dots/edge arrows and map markers, and lets the player manage them from a pins panel, the map and chat.

**Architecture:** A pure wire module plus store/feed copy the quest-status pattern (`packages/renderer/src/dreamweave/quests/`). Pure placement and model modules hold all the math and are unit-tested; thin view code (beam overlay, radar arrows, panel DOM) consumes them. Every hook into `main.ts`, `GameUI.ts` or the radar is a small `isDreamWeave()`-guarded call into a function under `packages/renderer/src/dreamweave/pins/`.

**Tech Stack:** TypeScript, three.js, vitest (`tests/verify-*.ts`). Repo: `Awful-Waffle-Rofl/dreamweave-web`, default branch **main**.

**Spec:** `docs/superpowers/specs/2026-12-04-world-pins-design.md` in the ACE repo; wire contract `Docs/WebClient/pins-v1.md` (ACE server plan Task 1). Build after that contract has merged so the golden bytes are final.

## Global Constraints

- Opcodes: `PinSubscribe 0x44570009`, `PinUpdate 0x4457000A`, `PinRequest 0x4457000B`; wire version 1; layout exactly as `pins-v1.md`.
- Slot colours (initial values, tuned in-game with the owner): 1 `#ff4a4a` red, 2 `#4a9bff` blue, 3 `#46e07a` green, 4 `#ffc23a` gold, 5 `#b46bff` violet.
- The client renders only what `PinUpdate` says; every user action is a `PinRequest`. No local pin state survives a disconnect.
- No beams for pins flagged Indoor, OtherRealm or Hidden, nor while the viewer is indoors.
- No world right-click menu: retail has none and the client keeps parity (`main.ts:5173`, `UIElement_SmartBoxWrapper::MouseUp @ 004e5820`). "Pin this" is a panel button and an unbound keybind acting on the selected target.
- DreamWeave code under `packages/renderer/src/dreamweave/pins/`; hook points guarded by `isDreamWeave()`, minimal diffs to upstream files. Not gated behind `automationAvailable`.
- All z-index values from `ui/ZIndexRegistry.ts`. ASCII hyphens only. `Math.random` nowhere, even in comments.
- New tests may not read `packages/**/*.ts` source text (hygiene test); extract wiring into a function and test that.
- Before every commit: `npx tsc -p tsconfig.json --noEmit`. Test one file: `ACJS_DAT_DIR=$HOME/ace-dats ACJS_TEST_LOCK=0 npx vitest run tests/<file>.ts` (run `npm ci` once in a fresh worktree).
- Perf: run `npx tsx tools/draw-census.ts --check` on Tasks 4-5; 5 beams + labels must stay within `docs/performance-budgets.md`. State the CI-time impact in the PR body (build-and-test is ~11 min).

## Review Focus

1. A `PinUpdate` with an unknown trailing field per entry (a v1.1 server) still parses every pin (Task 1 test `parse_skipsUnknownEntryTail`).
2. A pin 30 km away is still drawn, inside the current camera far plane even when haze has shortened it (Task 3 test `beamPlacement_farPin_clampedInsideCameraFar`).
3. Walking into a building or dungeon hides all beams immediately and walking out restores them (Task 3 test `beamVisible_viewerIndoors_false`).
4. A disconnect or relog clears every beam, radar dot and panel row, and resubscribes once (Task 2 test `feed_disconnect_clearsStore_andResubscribesOnce`).
5. A Disabled update while beams are showing removes them and the panel says pins are off (Task 2 test `store_disabled_clearsAndFlagsOff`).

---

### Task 1: Wire module

**Files:**
- Create: `packages/renderer/src/dreamweave/pins/pinWire.ts`, `tests/fixtures/dreamweave-pins-v1-golden.hex` (copied from `pins-v1.md` Golden samples)
- Test: `tests/verify-dreamweave-pins-wire.ts`

**Interfaces:**
- Produces: `PIN_SUBSCRIBE = 0x44570009`, `PIN_UPDATE = 0x4457000a`, `PIN_REQUEST = 0x4457000b`, `PIN_WIRE_VERSION = 1`; `enum PinFlag { Quest = 1, Hidden = 2, Indoor = 4, OtherRealm = 8 }`; `enum PinOp { SetHere = 1, SetTarget, SetMap, Clear, Hide, Unhide, Rename, ClearAllPlayer }`; `interface PinEntry { slot: number; flags: number; cellId: number; x: number; y: number; z: number; realmId: number; label: string; place: string }`; `interface PinUpdateMsg { kind: 'snapshot' | 'disabled'; serverNowUnix: number; entries: PinEntry[] }`; `parsePinUpdate(bytes: Uint8Array): { ok: true; msg: PinUpdateMsg } | { ok: false; error: { reason: string; detail: string } }` (never throws); `buildPinSubscribeMessage(): Uint8Array` (opcode included); `buildPinRequestMessage(req: { op: PinOp; slot?: number; targetGuid?: number; northSouth?: number; eastWest?: number; label?: string }): Uint8Array` (opcode included, label truncated to 32 UTF-8 bytes on a character boundary).

- [ ] **Step 1: Write failing tests:** `parse_goldenSnapshot` (fields equal the values in `pins-v1.md`), `parse_goldenDisabled`, `parse_skipsUnknownEntryTail`, `parse_wrongVersion_isError`, `parse_truncated_isError`, `buildRequest_matchesServerLayout` (every op, byte-for-byte against hand-assembled bytes), `buildRequest_truncatesLabelOnCharBoundary`.
- [ ] **Step 2: Run** `ACJS_TEST_LOCK=0 npx vitest run tests/verify-dreamweave-pins-wire.ts` - expect FAIL (module missing).
- [ ] **Step 3: Implement** following `questStatus.ts` (`>>> 0` on u32s, `pos = end` entry skip).
- [ ] **Step 4: Run** - expect PASS. `npx tsc -p tsconfig.json --noEmit` clean.
- [ ] **Step 5: Commit** `DreamWeave pins: wire module (v1)`.

### Task 2: Store, feed and session wiring

**Files:**
- Create: `packages/renderer/src/dreamweave/pins/pinStore.ts`, `pinFeed.ts`, `wirePins.ts`
- Modify: `packages/renderer/src/main.ts` (beside the quest-status points: construction ~:9702, subscribe ~:9792, message ingest ~:20538, teardown ~:6817)
- Test: `tests/verify-dreamweave-pins-feed.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: `class PinStore { apply(msg: PinUpdateMsg): void; clear(): void; readonly enabled: boolean; entries(): readonly PinEntry[]; readonly version: number /* bumps on every change */ }`; `class PinFeed { constructor(deps: { store: PinStore; send: (bytes: Uint8Array) => void; log: (t: string) => void }); subscribeOnce(): void; onConnectionEvent(e): void; reset(): void; request(req): void }`; `wirePins(deps): PinsSession` returning `{ store, feed, onLoginComplete(), onConnectionEvent(e), teardown() }` so `main.ts` gains one call per hook point.

- [ ] **Step 1: Write failing tests:** `store_snapshot_replacesAll`, `store_disabled_clearsAndFlagsOff`, `store_versionBumpsOnChange`, `feed_subscribesOncePerSession`, `feed_ingestsPinUpdate_ignoresOtherOpcodes`, `feed_disconnect_clearsStore_andResubscribesOnce`, `feed_request_sendsBuiltMessage`, `wirePins_teardown_clears` (fakes carry the real callback wiring).
- [ ] **Step 2: Run** - expect FAIL.
- [ ] **Step 3: Implement**; in `main.ts` send with `aceConnection.sendMessage(bytes, GameMessageGroup.UIQueue)` and call `onLoginComplete` beside `questStatusFeed.subscribeOnce()`, all under `isDreamWeave()`.
- [ ] **Step 4: Run** - expect PASS; tsc clean.
- [ ] **Step 5: Commit** `DreamWeave pins: store, feed and session wiring`.

### Task 3: Placement and text (pure)

**Files:**
- Create: `packages/renderer/src/dreamweave/pins/pinPlacement.ts`
- Test: `tests/verify-dreamweave-pins-placement.ts`

**Interfaces:**
- Consumes: `PinEntry`; `serverPositionToWorld` (`world/PositionCorrection.ts:107`), `isInteriorCellIndex`/`cellIndexOf` (`packages/shared/src/types.ts`).
- Produces: `PIN_COLORS: readonly string[]` (index = slot - 1); `pinWorld(e: PinEntry): { x: number; y: number; z: number }` (three.js axes); `beamVisible(e: PinEntry, viewerIndoors: boolean): boolean`; `beamPlacement(viewer: {x,y,z}, pin: {x,y,z}, cameraFar: number): { x: number; y: number; z: number; distance: number; far: boolean }` - true position when `distance <= min(PIN_FAR_DISTANCE, 0.8 * cameraFar)`, else that point along the horizontal bearing, `far: true`; `PIN_FAR_DISTANCE = 1500`; `formatPinDistance(metres: number): string` (`312 m` under 1000, else `1.4 km`); `bearing8(dxEast: number, dzSouth: number): 'N'|'NE'|'E'|'SE'|'S'|'SW'|'W'|'NW'`.

- [ ] **Step 1: Write failing tests:** `pinWorld_matchesServerPositionToWorld`, `beamVisible_hiddenIndoorOtherRealm_false`, `beamVisible_viewerIndoors_false`, `beamPlacement_nearPin_truePosition`, `beamPlacement_farPin_clampedInsideCameraFar` (30 km pin, cameraFar 900 -> distance from viewer 720, same bearing), `formatPinDistance_cases` (`0 m`, `999 m`, `1.0 km`, `12.3 km`), `bearing8_cardinalsAndDiagonals`.
- [ ] **Step 2: Run** - expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** - expect PASS; tsc clean.
- [ ] **Step 5: Commit** `DreamWeave pins: placement and distance text`.

### Task 4: Beam overlay

**Files:**
- Create: `packages/renderer/src/dreamweave/pins/PinBeamOverlay.ts`
- Modify: `packages/renderer/src/main.ts` (construct beside `QuestMarkerOverlay` ~:21427; update in the `if (draw)` block ~:21521 under the same gate as `updateQuestMarkers`)
- Test: `tests/verify-dreamweave-pins-beams.ts`

**Interfaces:**
- Consumes: Tasks 2-3.
- Produces: `class PinBeamOverlay { constructor(scene: THREE.Object3D); update(entries: readonly PinEntry[], viewer: {x,y,z}, viewerIndoors: boolean, camera: THREE.PerspectiveCamera): void; clear(): void; dispose(): void }`.

Look (initial, tuned in-game): additive, translucent vertical beam, `PIN_BEAM_HEIGHT = 400` m, alpha fading to 0 toward the top, a brighter thin core; `far` beams keep a constant on-screen width (scale with distance); within 60 m a ground ring and a label sprite `"<label> <distance>"` built with `nametagTextCanvas` / `nametagTextureFromCanvas` (`scene/Nametags.ts:299/316`). Pool of 5, one material per slot, `fog: false`, `depthWrite: false`, `raycast = () => {}`, `userData.indoorAnchor` as `QuestMarkerOverlay.ts:80-85`. The label texture is rebuilt only when its text changes (distance rounded to 10 m).

- [ ] **Step 1: Write failing tests:** `update_createsOneBeamPerVisiblePin`, `update_reusesPool_noNewMeshesOnSecondCall`, `update_hiddenPin_noBeam`, `update_viewerIndoors_hidesAll`, `beam_isNotPickable`, `beam_usesSlotColour`, `label_onlyWithin60m`.
- [ ] **Step 2: Run** - expect FAIL.
- [ ] **Step 3: Implement**; hook into `main.ts`.
- [ ] **Step 4: Run** - expect PASS; tsc clean; `npx tsx tools/draw-census.ts --check` within budget.
- [ ] **Step 5: Commit** `DreamWeave pins: light beams`.

### Task 5: Radar dots and edge arrows

**Files:**
- Create: `packages/renderer/src/dreamweave/pins/pinRadar.ts`
- Modify: `packages/renderer/src/ui/radar/SquareRadar.ts` (~:610-632: dots flagged `edge` are drawn as arrows at the edge via `compassEdgeInto`, `RadarView.ts:74`, instead of being culled), `packages/renderer/src/ui/RadarBlips.ts` (`RadarDot` gains optional `edge?: boolean` and `label?: string`), `packages/renderer/src/main.ts` (~:22632, append pin dots after `radarDotFeed.build`)
- Test: `tests/verify-dreamweave-pins-radar.ts`

**Interfaces:**
- Consumes: Tasks 2-3, `radarOffsetFromWorld` (`RadarBlips.ts:480`).
- Produces: `appendPinRadarDots(out: RadarDot[], entries: readonly PinEntry[], viewer: {x,z}, viewerCellId: number): void` - outdoor pins as coloured dots (`edge: true` so they clamp to the edge when off-radar, label = distance); indoor pins only when the viewer is indoors in the same landblock; no dots for OtherRealm or Hidden.

- [ ] **Step 1: Write failing tests:** `pinDots_outdoorPin_isEdgeDot_withSlotColour`, `pinDots_indoorPin_onlyInSameLandblockIndoors`, `pinDots_hiddenOrOtherRealm_none`, `edgeArrow_offRadarDot_clampedToEdge_pointsAlongBearing` (pure projection helper exported from `SquareRadar.ts`), `nonEdgeDots_stillCulled` (retail blips unchanged).
- [ ] **Step 2: Run** - expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** - expect PASS; tsc clean; draw census within budget.
- [ ] **Step 5: Commit** `DreamWeave pins: radar dots and edge arrows`.

### Task 6: Pins panel and keybinds

**Files:**
- Create: `packages/renderer/src/dreamweave/pins/pinsPanelModel.ts`, `PinsPanel.ts`
- Modify: `packages/renderer/src/input/KeybindClientActions.ts` (two client actions, ids next free after `0x1000f001` in that file, unbound by default), `packages/renderer/src/ui/FloatyWindowModel.ts` (a pins window id next free in that file, for position persistence), `packages/renderer/src/main.ts` (open/close, teardown)
- Test: `tests/verify-dreamweave-pins-panel.ts`

**Interfaces:**
- Consumes: Tasks 2-3.
- Produces: `pinsPanelRows(entries, enabled, viewer, viewerIndoors): PinsPanelRow[]` (always 5 rows; `{ slot, colour, label, where /* '1.4 km NE' | 'inside <place>' | 'another realm' | '' */, isQuest, hidden, empty }`) and `pinsPanelActions(row): ('hide'|'show'|'clear'|'rename')[]` (quest rows never offer clear/rename); `class PinsPanel { open(): void; close(): void; toggle(): void; render(rows): void }`. Actions: `Toggle pins panel`, `Pin selected target` (sends `SetTarget` for the selected guid; chat line `Select a target first.` when none).

Panel: title `Pins  n/5`, 5 rows (colour swatch, label, where, eye toggle, clear or lock), buttons `Pin here`, `Pin target`, `Clear all`. When the store is disabled, the body reads `Pins are turned off.` Rename is inline (click the label). Panel z-index from `ZLayer.PANEL_BASE`.

- [ ] **Step 1: Write failing tests:** `rows_alwaysFive_emptyMarked`, `rows_where_outdoorIndoorOtherRealm`, `actions_questRow_noClearNoRename`, `rows_disabled_showsOff`, `pinSelectedTarget_noSelection_sendsNothing`, `pinSelectedTarget_sendsSetTargetWithGuid`.
- [ ] **Step 2: Run** - expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** - expect PASS; tsc clean.
- [ ] **Step 5: Commit** `DreamWeave pins: pins panel and keybinds`.

### Task 7: Map and chat placement

**Files:**
- Create: `packages/renderer/src/dreamweave/pins/pinMapChat.ts`
- Modify: `packages/renderer/src/ui/GameUI.ts` (map panel: a DreamWeave-only right-click (`pointerdown` button 2) on `mapCanvas` beside the click handler at ~:24478; pin icons drawn in `updateMapMarkers` ~:24633 via `placeMarkerOnMap`, `MapMarkers.ts:147`; chat rows built by `buildSystemChatLine` ~:14950 get a small pin button on hover when the row text contains coordinates)
- Test: `tests/verify-dreamweave-pins-mapchat.ts`

**Interfaces:**
- Consumes: Tasks 2 and 6; `mapClickTeleportCell` (`MapMarkers.ts:360`), `gidToLcoord` (:277), `mapCoordsOfCell` (:139), `parseMapCoordsText` (`packages/shared/src/mapCoordsText.ts:26`).
- Produces: `mapPixelToPinCoords(area, px, py, placement): { ns: number; ew: number } | null`; `chatTextPinCoords(text: string): { ns: number; ew: number } | null`; both feed `feed.request({ op: PinOp.SetMap, northSouth, eastWest })`.

- [ ] **Step 1: Write failing tests:** `mapPixel_centre_isZeroZero`, `mapPixel_outsideArea_null`, `mapPixel_roundTripsWithPlaceMarkerOnMap` (within one cell), `chatText_findsCoordsInSentence` (`"Meet at 42.1N, 33.6E now"`), `chatText_noCoords_null`, `mapRightClick_nonDreamWeave_noop`.
- [ ] **Step 2: Run** - expect FAIL.
- [ ] **Step 3: Implement**; the retail left-click (PSR teleport) path stays untouched.
- [ ] **Step 4: Run** - expect PASS; tsc clean.
- [ ] **Step 5: Commit** `DreamWeave pins: place from map and chat`.

### Task 8: Whole-suite check

- [ ] **Step 1:** Full `npm test` here and in a throwaway baseline worktree on `origin/main`; the failing-file sets must match (about 51 files fail on a clean main).
- [ ] **Step 2:** `npx tsc -p tsconfig.json --noEmit`; `npx tsx tools/draw-census.ts --check`.
- [ ] **Step 3:** The owner checks live on stage: beams by day and by night (owner's settings), a pin far outside the loaded area, walking indoors and out, a quest replacement chat line, map right-click, chat pin button.

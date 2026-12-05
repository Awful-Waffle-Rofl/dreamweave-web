# World Pins round 2 - web client (add-pin popover) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add one circles-only add-pin popover and a pin cursor, opened from chat coordinate links, augmentation rows and the world map, and draw pins on the enhanced map and the world-map window.

**Architecture:**
- A pure model, `pinPopoverModel.ts`, computes slot states, tips and placement.
- A DOM view, `PinPopover.ts`, renders the bar and sends `SetMap` with a target slot.
- Each entry point is a thin adapter: it calls `openPinPopover(anchor, place)` and sets the pin cursor on hover.
- `MapView` gains a pin layer modelled on `setHouse`.

**Tech Stack:** TypeScript, three.js app, vitest (`tests/verify-*.ts`), happy-dom.

**Spec:** ACE repo `docs/superpowers/specs/2026-12-05-world-pins-add-pin-popover-design.md` (copied to `docs/superpowers/specs/` in the dw-web branch). Mock: https://claude.ai/artifact/GPnAVww87cmpgmMkLtDdDw

## Global Constraints

**The popover**
- It shows only 5 circles in slot order, in a rounded bar, with no header, footer or button text.
- Circle styles:
  - Empty: dashed ring.
  - Used: filled.
  - Quest: faded and disabled.
- Slot colours are `PIN_COLORS` (`pinPlacement.ts`): #ff4a4a, #4a9bff, #46e07a, #ffc23a, #b46bff.
- A pointer on the bar aims at the anchor. The bar opens above the anchor, or below it when the space above is less than the bar's height. It never overlaps the anchor rect. It is clamped on screen.
- Hover tip, one line, set with `textContent`. Exact forms:
  - `{n} {label} - {where}` for a used slot.
  - `{n} - pin here` for an empty slot.
  - `{label} - quest pin` for a quest slot.
  - `Move {label} here?` for an armed slot.
  - `{where}` is the `where` field `pinsPanelRows` (`pinsPanelModel.ts:17`) produces for that slot.
- Moving a used slot:
  - The first click on a used circle arms it: a ring plus a move glyph, and the tip `Move {label} here?`.
  - A second click on the SAME circle sends the move.
  - Any other click, or Escape, disarms.
- Close after sending, on Escape, or on a click outside.
- The popover sends `PinOp.SetMap` with `slot` 1-5, `northSouth`/`eastWest`, and `label` = the place name (the NPC name, else the coordinate text). The client never shows a result: the server's chat line does that.
- Z layer: `ZLayer.CONTEXT_MENU`. No z-index literals.

**The pin cursor**
- A client-drawn gold pin (an SVG data URL in a CSS `cursor: url(...) 11 29, pointer`), with its hotspot at the tip.
- It shows only over pinnable things, only in DreamWeave, and only while `pinsSession.store.enabled`.
- The dat UICURSOR table has no pin cursor (`packages/renderer/src/ui/CursorManager.ts` header). This is web-client art, not a client file.

**Entry points**
- Map: a left-click opens the popover unless `gameUI.mapTeleportAllowed()` is true, in which case the existing teleport runs and the popover does not open. The pin cursor shows on the map only when teleport is not allowed. A drag past `DRAG_START_PX` never opens it.
- Augmentation rows: a click opens the popover for the row's NPC with coordinates. With several NPCs, the nearest to the player is used. `coords === null` rows (the Drift brokers) show no pin cursor and do nothing. An `approx` NPC adds ` (approximate)` to the place label shown in tips. The pin label stays the name.
- Chat: plug into `setChatCoordClickHandler` (`dreamweave/ui/chatLinkClicks.ts:37`), anchored to `click.rect`. Remove the round-1 hover Pin button (`decorateChatRowWithPin`, `pinMapChat.ts:109`, and its call at `GameUI.ts:15272`).

**Indicators**
- Pins draw on `MapView` (the enhanced panel and `WorldMapWindow`) in slot colours, skipping Hidden and OtherRealm pins.
- They redraw only when `store.version` changes.
- Pins never go through `setMarkers`, so the zoom bands never hide them.

**Repo rules**
- Everything is DreamWeave only, and every hook is gated on `isDreamWeave()`.
- No Math.random, even in comments.
- Tests never read `packages/**/*.ts` source text.
- ASCII hyphens only.
- `ACJS_DAT_DIR=$HOME/ace-dats` on every run.
- One vitest process at a time.
- The full suite runs in PR CI, not locally (the shared lock).
- Kill processes by PID only.

## Review Focus

1. **Anchor near the top edge** (a chat link on the first visible line, or a map spot at the top). Expect: the bar opens below, still not covering the anchor, with the pointer flipped.
2. **The store changes while the bar is open** (a quest pin lands in slot 3). Expect: the circles re-render, and an armed slot that is now a quest slot disarms.
3. **A double-click on an EMPTY circle.** Expect: exactly one request, because the bar closes after the first click.
4. **The map in an admin session.** Expect: no popover and no pin cursor, and the teleport still fires (the existing PSR test stays green).
5. **Pins turned off while hovering a link.** Expect: the cursor reverts on the next move, and a click does nothing.

---

### Task 1: Popover model, view and cursor

**Files:**
- Create: `packages/renderer/src/dreamweave/pins/pinPopoverModel.ts`, `packages/renderer/src/dreamweave/pins/PinPopover.ts`, `packages/renderer/src/dreamweave/pins/pinCursor.ts`
- Modify: `packages/renderer/src/main.ts` (one host instance, built where `pinsSession` is wired; closed on `teardownWorldState`)
- Test: `tests/verify-dreamweave-pins-popover.ts`

**Interfaces:**
- Produces:
  - `type PinSlotView = { slot: number; color: string; state: 'empty'|'used'|'quest'|'armed'; tip: string }`
  - `pinPopoverSlots(entries: readonly PinEntry[], armed: number|null, viewer: Vec3, viewerIndoors: boolean): PinSlotView[]`
  - `pinPopoverPlacement(anchor: {left;top;width;height}, bar: {w;h}, screen: {w;h}): { x: number; y: number; below: boolean; pointerX: number }`
  - `interface PinPlace { northSouth: number; eastWest: number; label: string; tipPlace?: string }`
  - `openPinPopover(anchor: {left;top;width;height}, place: PinPlace): void` and `closePinPopover(): void`, exported from `PinPopover.ts` through a module-level host set by `installPinPopover(deps: { store: PinStore; feed: PinFeed; viewer: () => {pos: Vec3; indoors: boolean}; root: HTMLElement })`.
  - `PIN_CURSOR: string` (a CSS cursor value) and `setPinCursor(el: HTMLElement, on: boolean): void`, from `pinCursor.ts`.

- [ ] **Step 1: Write failing tests**
  - Model:
    - `slots_states`: empty, used, quest and armed are computed from entries plus `armed`, with the exact tip strings from Global Constraints.
    - `placement_above_whenRoom`: the bar's bottom is at or above `anchor.top`.
    - `placement_below_nearTop`: the bar's top is at or below `anchor.top + anchor.height`, with `below` true.
    - `placement_clampedHorizontally`: the bar stays on screen, and `pointerX` still points at the anchor's centre (clamped inside the bar).
  - View (happy-dom):
    - `empty_click_sendsSetMapWithSlot_andCloses`: one request `{op: SetMap, slot: 3, northSouth, eastWest, label}`, then the root is removed.
    - `used_firstClickArms_secondSends`.
    - `used_armThenOtherClick_disarms`.
    - `quest_disabled_noRequest`.
    - `escape_and_outsideClick_close`.
    - `doubleClickEmpty_oneRequest`.
    - `storeChangeWhileOpen_rerenders_and_disarmsQuest`.
    - `tip_usesTextContent` (an `<img onerror>` label stays text).
    - `zLayer_contextMenu`.
  - Cursor:
    - `pinCursor_isUrlWithHotspot`: matches `/^url\("data:image\/svg\+xml,.+"\) 11 29, pointer$/`.
    - `setPinCursor_off_restores` the element's previous cursor.
- [ ] **Step 2:** `ACJS_DAT_DIR=$HOME/ace-dats ACJS_TEST_LOCK=0 timeout -k 30 600 npx vitest run tests/verify-dreamweave-pins-popover.ts`. Expected: FAIL (modules missing).
- [ ] **Step 3:** Implement. Rendering follows the mock.
  - Circles are 30 px with a 6 px gap.
  - The bar is `#1b1712` with an 1 px `#8a6c34` border and a 22 px radius.
  - The pointer is a 7 px CSS triangle.
  - The armed glyph is U+21BA.
  - The view subscribes to `store.version` and re-renders on change.
- [ ] **Step 4:** Rerun the test, then `timeout -k 30 900 npx tsc -p tsconfig.json --noEmit`. Expected: PASS, exit 0.
- [ ] **Step 5:** Commit.

### Task 2: Map entry point and the MapView pin layer

**Files:**
- Modify:
  - `packages/renderer/src/dreamweave/map/MapView.ts`:
    - add `setPins` and `drawPins`;
    - the hover hit-test beside the house at :363;
    - `onClickCell` gets the screen position at :358.
  - `packages/renderer/src/dreamweave/map/EnhancedMapPanel.ts`: the click at :270, the host interface at :36.
  - `packages/renderer/src/dreamweave/map/WorldMapWindow.ts`: wire `onClickCell` and `setPins`.
  - The retail map in `packages/renderer/src/ui/GameUI.ts`:
    - replace the round-1 right-click `attachMapPinPlacement` at :25487 with the left-click rule (teleport if allowed, otherwise the popover);
    - keep `refreshPinMapIcons`.
  - `main.ts`: feed pins to both MapView hosts on `store.version` change.
- Test: `tests/verify-dreamweave-pins-map-popover.ts`. Also extend `tests/verify-dreamweave-map-view.ts`, `verify-dreamweave-map-panel.ts` and `verify-dreamweave-world-map-window.ts` only where their own fixtures need the new callback shape.

**Interfaces:**
- Consumes: Task 1's `openPinPopover`, `PIN_CURSOR`, `setPinCursor`.
- Produces:
  - `MapView.setPins(pins: readonly MapPin[]): void`, where `interface MapPin { cell: Cell; color: string; label: string }`, built by `pinsToMapPins(entries, viewerRealm)` in `dreamweave/pins/pinMapView.ts`.
  - `onClickCell(gid: number | null, at: { clientX: number; clientY: number }) => void`.

- [ ] **Step 1:** Write failing tests.
  - `pinsToMapPins_skipsHiddenAndOtherRealm_colorsBySlot`.
  - `mapView_setPins_drawsAfterHouse_andHoverReportsLabel` (the house test pattern).
  - `enhancedPanel_click_player_opensPopover_withMapCoords`.
  - `enhancedPanel_click_admin_teleports_noPopover`.
  - `enhancedPanel_drag_noPopover`.
  - `worldMapWindow_click_opensPopover`.
  - `retailMap_leftClick_player_opensPopover`.
  - `retailMap_leftClick_admin_teleports`. The existing PSR test stays green.
  - `cursor_pin_onlyWhenTeleportNotAllowed`.
  - `mapPins_redrawOnlyOnVersionChange`. Same version, no redraw: count `setPins` calls.

  Use a fake `openPinPopover` host to capture the anchor and place.
- [ ] **Step 2:** Run the new file. Expected: FAIL.
- [ ] **Step 3:** Implement.
  - The anchor rect is an 8 px box around the click.
  - The place label is `${ns}N, ${ew}E` with 1 decimal, in AC form (S/W for negatives).
  - Map coordinates come from the clicked gid's cell centre via `mapCells.ts`.
- [ ] **Step 4:** Run the new file and the three map test files, one at a time, then tsc. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 3: Augmentation rows

**Files:**
- Modify: `packages/renderer/src/dreamweave/ui/charInfoAugs/augPanel.ts`, via `AugListDeps` at :15. Add an optional `pinNpc?: (npc: AugNpc, rowRect: DOMRect) => void` and an `isPinnable?: () => boolean`.
- Wire it in `main.ts` or GameUI, wherever `mountAugList` is called.
- Create: `packages/renderer/src/dreamweave/pins/pinAugNpc.ts`, which exports `nearestAugNpc(npcs: readonly AugNpc[], viewerNsEw: {ns: number; ew: number} | null): AugNpc | null` (null when no NPC has coords; first-with-coords when the viewer position is unknown).
- Test: `tests/verify-dreamweave-pins-aug.ts`

**Interfaces:**
- Consumes: Task 1's `openPinPopover` and `setPinCursor`.
- Requires: the player's current map coordinates [?]. Find what the radar or coords display already uses (for example the radar's `42.6N 32.9E` readout) and reuse it, never re-derive it.

- [ ] **Step 1:** Write failing tests.
  - `nearestAugNpc_picksNearest`.
  - `nearestAugNpc_skipsNullCoords`.
  - `nearestAugNpc_allNull_null`.
  - `augRow_click_opensPopover_withNpcNameLabel_andCoords`.
  - `augRow_nullCoords_noCursor_noPopover`.
  - `augRow_approx_tipPlaceSaysApproximate`.
  - `augRow_nonDreamWeave_noPinAction`.
  - `augRow_pinsOff_noCursor`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Parse coordinates with `parseMapCoordsText` (`packages/shared/src/mapCoordsText.ts:26`).
- [ ] **Step 4:** Run this file, the existing char-info aug test file(s) (`ls tests | grep -i aug`), and tsc. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 4: Chat coordinate links, and the round-1 button removed

**Files:**
- Modify:
  - `main.ts`: `setChatCoordClickHandler`. Only in DreamWeave, and only while `store.enabled`.
  - `packages/renderer/src/dreamweave/ui/chatLinkClicks.ts`:
    - add `setChatCoordCursor(css: string | null)`, so the coordinate link's hover cursor becomes `PIN_CURSOR`;
    - its default stays the current pointer.
  - `pinMapChat.ts`: delete `decorateChatRowWithPin` and its tests.
  - `GameUI.ts:15272`: drop the call.
- Test: `tests/verify-dreamweave-pins-chatlink.ts`. Update `tests/verify-dreamweave-pins-mapchat*.ts` to drop the removed button's cases.

**Interfaces:**
- Consumes: `ChatCoordClick` (`chatLinkClicks.ts:11-27`), and Task 1's API.

- [ ] **Step 1:** Write failing tests.
  - `coordClick_opensPopover_anchoredToRect_withValueLabel`. Label = `click.value`, and ns/ew come from `click.coords`.
  - `coordClick_unparsed_noPopover`.
  - `coordClick_pinsOff_noPopover`.
  - `chatCoordCursor_isPinCursor_whenEnabled`.
  - `noHoverPinButton_onCoordRows`: a row with coordinates gets no `[data-pin-chat]`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run this file, the updated mapchat files, the chat-links test file(s) (`ls tests | grep -i chatlink`), and tsc. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 5: Whole-branch check

- [ ] **Step 1:** Run `timeout -k 30 900 npx tsc -p tsconfig.json --noEmit` and `ACJS_DAT_DIR=$HOME/ace-dats timeout -k 30 900 npx tsx tools/draw-census.ts --check`. Expected: exit 0, identical to the baseline.
- [ ] **Step 2:** The full suite runs in the PR's CI. Compare its failing set against main's latest green run.
- [ ] **Step 3:** Owner live checks:
  - chat link click;
  - augmentation row;
  - map click as a player, and as an admin;
  - moving a used colour;
  - a dungeon refusal via `/pin here` in a dungeon;
  - map markers on both map views;
  - the pin cursor in each place.

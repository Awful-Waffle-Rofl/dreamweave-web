# World Pins round 2 - add-pin popover - design

Date: 2026-12-05. Status: draft for owner approval. Builds on `2026-12-04-world-pins-design.md` (shipped: WaffleACE #2519, dreamweave-web #209).

## Intent

Players should be able to pin a place from wherever they meet it: coordinates someone posted in chat, an augmentation NPC listed in Character Information, or a spot on the world map. Each path opens the same small popover, which shows the 5 pin colours. An empty colour pins at once. A colour already in use asks first, then moves that pin. Pins never go inside dungeons.

Mock: https://claude.ai/artifact/GPnAVww87cmpgmMkLtDdDw

## Owner decisions (2026-12-05)

- **Map click.** A user who can teleport from the map (PSR/admin) gets the teleport on left-click, which overrides the pin. For everyone else, a left-click opens the popover.
- **Where pins are allowed.** Every realm allows pins; only dungeons are excluded.
- **Chat coordinates.** Coordinates in chat become visibly clickable as part of this update.

## Goals

- One shared add-pin popover, opened from:
  1. a click on chat coordinates;
  2. a click on an augmentation row (pins the NPC who grants it);
  3. a click on the world map.
- The popover offers all 5 slots:
  - **Empty:** pins there at once.
  - **Used by a player pin:** asks "Move pin N 'label' here?", then moves it.
  - **Quest pin:** locked.
- No pin may be placed in a dungeon, however it is made (popover, Pins panel, `/pin`).
- Pins show on the world map (the enhanced map panel and the full world-map window) and on the radar when in range, as the radar already does.

## Non-goals

- Renaming in the popover. Rename stays in the Pins panel.
- Any header, footer or button text in the popover.
- Pinning to a moving target from these paths. All three are map positions.
- Pins in dungeons, including a dungeon-entrance fallback.

## The design

### Popover (dreamweave-web)

- **Pin cursor (owner, 2026-12-05).** Hovering anything that can open the popover (a chat coordinate link, an augmentation row with coordinates, or a map spot for a user who cannot teleport) swaps the mouse cursor for a pin. It is drawn by the client, because the dat's UICURSOR table has no pin cursor (`packages/renderer/src/ui/CursorManager.ts` header). It uses the same `cursor: url(...)` mechanism as CursorManager. The hotspot is the pin's tip.
- **Contents: circles only (owner, 2026-12-05).** There is no header or footer text: just 5 colour circles in slot order, in a rounded bar.
  - **Empty slot:** dashed ring.
  - **Used slot:** filled.
  - **Quest slot:** faded and disabled.
- **Pointer.** A small pointer on the bar aims at the clicked spot. The bar opens above the spot, or below it when there is no room. It never covers the coordinates or the NPC name being pinned.
- **Hover tip.** The only words are a one-line tip above the bar while hovering a circle: "2 Mosswart camp - 640 m W", "3 - pin here", or "Ruins of Tirethas - quest pin".
- **Confirm.** The first click on a used circle arms it: it gets a ring and a move glyph, and the tip reads "Move Mosswart camp here?". A second click on that circle moves the pin. Clicking anything else, or pressing Escape, disarms it.
- **Closing.** It closes after a pin, on Escape, or on a click outside. The chat line from the server confirms the result.
- **Label.** The pin's label is the place name: the NPC's name, otherwise the coordinate text, cut to 32 bytes.
- **Placement and layer.** It is kept on screen. Use `ZLayer.CONTEXT_MENU`.
- **Text.** Labels and tips are set with `textContent` only.
- **Pins off.** When pins are turned off, nothing shows the pin cursor, and a click does nothing.
- **Dungeons.** Map and augmentation coordinates are always outdoor, so the client never offers a dungeon spot. A server refusal reaches the player as a chat line.

### The three entry points (dreamweave-web)

1. **Chat coordinates.**
   - Coordinate text in chat is drawn as a link (underlined, link colour). Clicking it opens the popover.
   - This plugs into the chat-tabs work's `setChatCoordClickHandler` (`dreamweave/ui/chatLinkClicks.ts`, currently on that session's unmerged branch). The click must carry the screen position.
   - The hover-only "Pin" button from round 1 (`pinMapChat.ts`) is removed.
   - The chat-tabs session confirmed it on 2026-12-05. Its PR (dreamweave-web #224, branch `chat-tabs/final-fixes`) adds `clientX`, `clientY` and `rect` (the link's box in client pixels) to `ChatCoordClick`. It matches coordinates only when both numbers carry a decimal ("12.3N, 45.6E"). The chat entry point is built after that PR merges; the other two do not wait for it. The final type was committed as 10645d8f on that branch: `ChatCoordClick { value; coords: GoCoords | null (north/east positive); modifiers {shift, ctrl, alt, meta}; clientX; clientY; rect {left, top, width, height} }`, where `rect` is the clicked line segment in viewport pixels and is correct on a scaled HUD.
2. **Augmentation rows.**
   - Clicking a row in Character Information's augmentation list opens the popover for that row's NPC.
   - The source is the client table `dreamweave/ui/charInfoAugs/augTable.ts`: `{name, town, coords}`. 53 of 56 NPC lists have coordinate text.
   - A row with several NPCs pins the one nearest the player. The tip names that NPC. With no header, there is no NPC chooser (my call).
   - When `coords` is null (the 3 Drift Network brokers), the row shows no pin action.
   - When `approx` is true, the header notes "(approximate)".
3. **World map.**
   - A left-click on the enhanced map panel or the full world-map window (both `MapView`) opens the popover at those map coordinates, unless the user can teleport, in which case the existing teleport runs instead.
   - The retail map panel keeps its round-1 right-click pin. It too switches to the popover, with left-click following the same rule.

All three send `SetMap(ns, ew, slot, label)`.

### Map and radar indicators (dreamweave-web)

- **MapView** gets a pin marker layer in slot colours, used by the enhanced panel and the world-map window. Per the map session (2026-12-05), it is modelled on `MapView.setHouse`: a `setPins(pins)` that marks the view dirty, is drawn after markers and the house, and is hit-tested in the same hover path. It stays out of `setMarkers`, so the zoom bands never hide pins. Clicks go through `callbacks.onClickCell`, which gains the click's screen position. The host (`EnhancedMapPanel` at about :270, and `WorldMapWindow`, which doesn't wire clicks yet) chooses between teleport and the popover. A drag past `DRAG_START_PX` never opens it. It skips Hidden pins and pins in another realm, matching round 1.
- **Refresh.** Markers refresh when the pin store's version changes, never every frame.
- **Radar.** No change. In-range pins are dots, and out-of-range pins are edge arrows.

### Server (ACE)

1. **Target slot.**
   - A player Set request (`SetHere`, `SetTarget`, `SetMap`) with `Slot` 1-5 targets that slot.
     - **Empty slot:** the pin goes there.
     - **Player pin in it:** that pin is replaced in place. Its slot keeps its colour; label, position and created time are new.
     - **Quest pin in it:** refused with "Pin N is a quest pin."
   - `Slot` 0 keeps today's lowest-free behaviour, so `/pin` and the Pins panel are unchanged.
   - This uses the existing `Slot` field in `PinRequest`, so there is no wire version bump. `pins-v1.md` documents the new meaning: 0 = lowest free, 1-5 = target.
2. **No dungeon pins.**
   - Every player Set refuses a position inside a dungeon, with "Pins can't be placed inside a dungeon."
   - A position inside a building on an outdoor landblock is allowed. The pin is stored at the building's cell, as today.
   - Quest pins follow the same rule: `SetQuestPin` into a dungeon is refused with a debug log.
   - "Dungeon" means the cell's landblock has no outdoor terrain, i.e. a dungeon landblock. Building interiors are not dungeons. The exact test is the builder's, and must be verified against the dat (for example `LandblockInfo`).
   - Existing pins already in a dungeon load as they are and can be cleared. No migration.
3. **Confirmation text** (retail `/pin` path) is unchanged, because `/pin` sends slot 0.

## Mocks

The interactive mock is at the link above. Text sketch:

```
+--------------------------------------+
| Fiun Luunere          95.6N, 57.1W   |
| (1) [2] (3) [#] (5)                  |   ( ) empty dashed  [ ] used  [#] quest, locked
| 2 Mosswart camp - 640 m W            |
+--------------------------------------+
  click [2] ->  Move pin 2 'Mosswart camp' here?   [Cancel] [Move]
```

## Left to the builder

- Popover styling within the mock's look; the exact link colour for chat coordinates.
- The dungeon-landblock test, verified against the dat.
- MapView's marker drawing (DOM or canvas), within the no-per-frame-work rule.

## Verification

- **Server.** Tests for: target slot empty, target slot holding a player pin (replaced, colour kept), target slot holding a quest pin (refused), slot 0 unchanged, a dungeon position refused for `SetHere`, `SetTarget` and `SetMap` and for quest pins, and a building interior allowed.
- **Client.**
  - Popover model tests: slot states, confirm flow, the quest lock, pins off, the server refusal shown.
  - One test per entry point that the wiring reaches the popover, including the teleport-overrides rule on the map.
  - A test that map markers follow the store.
- **Owner live checks.** Chat link click, augmentation row, map click as a player and as an admin, moving a used colour, a dungeon refusal, and map markers on both map views.

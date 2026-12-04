# Square Radar Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the end-of-retail radar with a square, resizable, zoomable, player-facing radar that draws a weapon-range ring and, in dungeons, a true-angle dungeon map, at under 0.5 ms a frame.

**Architecture:** A new `ui/radar/` module owns the square radar: pure view math, cached dot sprites, a culled Path2D dungeon layer built from the existing `dungeonMapModel`, the weapon-ring rule, and a DOM window class that GameUI mounts instead of the old disc when the era says so. The 1999 era keeps the old disc code path untouched. main.ts feeds it the same `RadarDot` list as today plus view inputs.

**Tech Stack:** TypeScript, Canvas2D (Path2D, `setTransform`), DOM, vitest (+ happy-dom where DOM is needed; Path2D and canvas contexts are stubbed in tests, as `tests/verify-ub-maps-perf.ts:36-60` does).

**Spec:** `docs/superpowers/specs/2026-12-04-radar-redesign-design.md` (approved 2026-12-04). Visual reference: claude.ai artifact Tw9bzBn2bQWJBEdRZfHsyU; where it differs (its grip is bottom-right), the spec wins.

All source paths are under `packages/renderer/src/` unless they start with `packages/`, `tests/`, `tools/` or `docs/`.

## Global Constraints

- Zoom: view radius (centre to square edge) 10 m to 200 m, default 75 m, each wheel notch multiplies or divides by 1.15; wheel event consumed (never zooms the camera); persisted per account in localStorage.
- Size: square canvas, default 180 design px, min 120, max 480; coordinate strip underneath, full width, as today.
- Grip: bottom-left corner; dragging it keeps the window's top-right corner fixed; hidden while locked. Default window position: screen upper right (`{ top: 0, right: 0 }`, as today, `ui/GameUI.ts:12462-12464`).
- Lock stops move and resize; zoom still works while locked. Padlock and move icon stay in the top corners as today.
- No indoor zoom-in for the radar view. `radarRangeFor` (speech hearing `main.ts:1835`, tell candidates `main.ts:16080`) and `world/ObjectRangeChecks.ts` keep the retail 25/75 rule unchanged.
- Rotation: player facing up (`radarHeadingRadians`), unchanged.
- Dots: retail colours, shapes, 5 m height dimming and selected box unchanged (`selectBlipColor`, `selectBlipShape`, `blipPixels`, `selectedPixels`, `blipBrightness`). Fixed screen size at every zoom (scaled by devicePixelRatio only). No labels; hover tooltip and click-to-select keep today's rules and `RADAR_BLIP_HOVER_DIST_SQ`.
- Weapon ring: wielded missile launcher or thrown weapon with a known velocity -> `getMaxMissileRange(velocity)`; anything else, or unknown velocity, -> 75 m. A velocity is unknown when `!estimated && (maxVelocity === 1.0 || maxVelocity === 0)` (the stand-in case of `appraisedMissileVelocity`). Missing appraisal -> one silent appraisal per weapon guid via the quiet path (`quietAppraisals.add(guid >>> 0); sendIdentifyAction?.(guid, true)`, pattern `main.ts:16145`); no Examine window.
- Dungeon map: only when `isDungeonCell` is true for the player's cell; walls stroked at their true angle (line between `a` and `b`), widths 0.5 m (wall) / 0.3 m (inner, ramped) clamped to >= 1 device px; floors and stairs filled; floor shading via `layerTint(playerZ, layer, false)`; no grid, no axis snapping. Map colours muted (mockup: walls `#a9bccf`, floor `#7890a8` at 0.24 alpha, stairs `#9bb06e` at 0.38 alpha).
- Era: square radar for `'eor'` only. 1999 keeps today's radar exactly (round, 120 px, its visibility rule).
- Perf budget: radar total (dot feed + draw) under 0.5 ms mean and 1 ms p95 per frame at 480 px, zoomed to 200 m, in the largest local dungeon and at Holtburg noon, `--throttle 4`. No per-frame allocation in the draw path; canvas backing store resized only on size or DPR change. Perf covenant (`docs/performance-budgets.md`) applies: no skipped frames, no visible change except the intended ones.
- ASCII hyphens only in code, comments, commits and PR text.
- Tests run with a ceiling: `timeout -k 30 600 npm run test:file -- <file>`; full suite `timeout -k 30 1800 npm test`.
- CI-time impact must be stated in the PR body (new tests are pure unit tests; expected under +10 s).

## Review Focus

1. **Dot exactly on the square's corner or edge** (zoomed so an object sits at radius x sqrt 2): it must draw and be clickable, not vanish because the feed still filters by a circle. Test in Task 1 and Task 6.
2. **Leaving a dungeon through a portal, or relogging inside one:** the map must drop on exit and rebuild on entry to a different dungeon, never show the previous dungeon. Test in Task 6.
3. **Resize past the screen edge or below 120 / above 480:** the window stays on screen, square, and its top-right corner stays put. Test in Task 5.
4. **Swapping weapons quickly (bow -> sword -> bow):** the ring follows the current weapon, and at most one appraisal goes out per bow guid. Test in Task 4.
5. **High-DPI or browser zoom change mid-session:** canvas backing store follows DPR, dots stay crisp and fixed-size, hit-testing still lands on the dot under the pointer. Test in Task 5.

---

### Task 1: Radar view math

**Files:**
- Create: `ui/radar/RadarView.ts`
- Test: `tests/verify-square-radar-view.ts`

**Interfaces:**
- Produces:
  - `export const RADAR_ZOOM_MIN = 10, RADAR_ZOOM_MAX = 200, RADAR_ZOOM_DEFAULT = 75, RADAR_ZOOM_STEP = 1.15;`
  - `export const RADAR_SIZE_MIN = 120, RADAR_SIZE_MAX = 480, RADAR_SIZE_DEFAULT = 180;`
  - `export function zoomAfterWheel(viewRadius: number, deltaY: number): number` (deltaY > 0 zooms out, < 0 zooms in, 0 unchanged; clamped).
  - `export function projectBlip(dx: number, dz: number, headingRad: number, viewRadius: number, half: number): { x: number; y: number } | null` (dx east, dz south, as `blipScreenPosition`; returns un-truncated canvas px with centre at (half, half); null outside the square [0, 2*half]).
  - `export function feedRangeFor(viewRadius: number): number` (= viewRadius * Math.SQRT2, so the feed's circle covers the square's corners).
  - `export function compassEdgePoint(dirEast: number, dirSouth: number, headingRad: number, half: number, inset: number): { x: number; y: number }` (where the ray from centre in that world direction meets the square inset by `inset` px).
  - `export function resizeFromBottomLeft(start: { left: number; top: number; size: number }, pointerDx: number, pointerDy: number, screenW: number, screenH: number): { left: number; top: number; size: number }` (size = clamp(start.size + max(-pointerDx, pointerDy)); right edge `start.left + start.size` fixed; result clamped on screen).

- [ ] **Step 1: Write the failing tests**

```ts
import { blipScreenPosition } from '../packages/renderer/src/ui/RadarBlips';
// golden: the new projection, truncated, equals the retail projection for the same inputs (pins axis and rotation conventions)
it('projectBlip matches blipScreenPosition when truncated', () => {
  for (const [dx, dz, hDeg] of [[10, -20, 0], [-30, 5, 90], [12.7, 40.2, 217], [0, -74, 359]]) {
    const old = blipScreenPosition(dx, dz, hDeg, 75, 60, 60, 60);
    const nu = projectBlip(dx, dz, hDeg * Math.PI / 180, 75, 60);
    expect(nu && { x: Math.trunc(nu.x), y: Math.trunc(nu.y) }).toEqual(old);
  }
});
it('object at the corner distance is inside the square', () => {
  const r = 75; const p = projectBlip(r * 0.99, r * 0.99, 0, r, 90);
  expect(p).not.toBeNull();
  expect(Math.hypot(r * 0.99, r * 0.99)).toBeLessThan(feedRangeFor(r));
});
it('zoom clamps and steps by 1.15', () => {
  expect(zoomAfterWheel(75, 100)).toBeCloseTo(86.25);
  expect(zoomAfterWheel(75, -100)).toBeCloseTo(75 / 1.15);
  expect(zoomAfterWheel(199, 100)).toBe(200);
  expect(zoomAfterWheel(10.5, -100)).toBe(10);
  expect(zoomAfterWheel(75, 0)).toBe(75);
});
it('compass N sits at top centre when facing north, at the right edge when facing west', () => {
  expect(compassEdgePoint(0, -1, 0, 90, 11)).toEqual({ x: 90, y: 11 });
  const p = compassEdgePoint(0, -1, -Math.PI / 2 /* facing west */, 90, 11);
  expect(p.x).toBeCloseTo(169); expect(p.y).toBeCloseTo(90);
});
it('resize from bottom-left keeps the top-right corner and clamps', () => {
  const s = { left: 1000, top: 0, size: 180 };
  expect(resizeFromBottomLeft(s, -60, 10, 1920, 1080)).toEqual({ left: 940, top: 0, size: 240 });
  expect(resizeFromBottomLeft(s, 500, 0, 1920, 1080).size).toBe(120);
  expect(resizeFromBottomLeft(s, -900, 0, 1920, 1080).size).toBe(480);
  expect(resizeFromBottomLeft({ left: 100, top: 0, size: 180 }, -300, 0, 1920, 1080).left).toBeGreaterThanOrEqual(0);
});
```

Fix the west-facing sign in the compass test to whatever `radarHeadingRadians` convention gives (compass radians, 0 = north, clockwise); the assertion that matters is that the letter is on the edge (`x === 2*half - inset` or `y === inset`, etc.) and on the correct side for that heading.

- [ ] **Step 2: Run, expect FAIL (module missing):** `timeout -k 30 600 npm run test:file -- tests/verify-square-radar-view.ts`
- [ ] **Step 3: Implement `ui/radar/RadarView.ts`** with the signatures above. `projectBlip` uses the same rotation as `blipScreenPosition` (`RadarBlips.ts:491-511`) without `Math.trunc`, ppm = `half / viewRadius`.
- [ ] **Step 4: Run, expect PASS.** Mutation-prove the golden test: flip the sign of `sinH`, watch it fail, restore.
- [ ] **Step 5: Commit** `git add packages/renderer/src/ui/radar/RadarView.ts tests/verify-square-radar-view.ts && git commit -m "Radar: square view math (projection, zoom, resize, compass)"`

### Task 2: Dot sprites

**Files:**
- Create: `ui/radar/RadarSprites.ts`
- Test: `tests/verify-square-radar-sprites.ts`

**Interfaces:**
- Consumes: `blipPixels`, `selectedPixels`, `blipBrightness`, `scaleBlipColor`, `RadarBlipShape` from `ui/RadarBlips.ts`.
- Produces:
  - `export class RadarSprites { constructor(makeCanvas: (w: number, h: number) => HTMLCanvasElement | OffscreenCanvas); setScale(devicePxPerRetailPx: number): void; blip(color: string, shape: RadarBlipShape, dy: number): CanvasImageSource & { width: number; height: number }; selectedBox(): CanvasImageSource; get size(): number; }`
  - Each sprite is the retail pixel pattern (`blipPixels(shape, c, c)`) painted at `scale` device px per retail pixel, colour already brightness-scaled by `blipBrightness(dy)`. Cache key = `color|shape|brightness`; `setScale` with a new value clears the cache.

- [ ] **Step 1: Failing tests:** (a) two `blip()` calls with the same key return the same object and `makeCanvas` was called once; (b) changing `dy` across the 5 m threshold gives a different sprite; (c) the painted pixel set (record `fillRect` calls on a stub context) equals `blipPixels(shape, c, c)` scaled by `scale`; (d) `setScale(2)` then `blip()` creates a new canvas of twice the size.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** One `fillRect` per retail pixel at sprite build time only.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `"Radar: cached retail dot sprites"`

### Task 3: Dungeon radar layer

**Files:**
- Create: `ui/radar/DungeonRadarLayer.ts`
- Test: `tests/verify-square-radar-dungeon-layer.ts`

**Interfaces:**
- Consumes: `DungeonMap`, `DungeonMapCell`, `layerTint`, `layerOf` from `ui/maps/dungeonMapModel.ts`.
- Produces:
  - `export interface Path2DLike { moveTo(x: number, y: number): void; lineTo(x: number, y: number): void; closePath(): void }`
  - `export class DungeonRadarLayer { constructor(map: DungeonMap, makePath: () => Path2DLike = () => new Path2D()); readonly landblock: number; draw(ctx: CanvasRenderingContext2D, view: { px: number; py: number; pz: number; headingRad: number; ppm: number; half: number; dpr: number }): number; }`
  - `px, py` are landblock-local metres (the model's frame), `pz` the player's z. `draw` returns the number of cells it drew (for tests and the perf assertion).
  - Build: per cell, one path per kind group (ground = floor; stairs; full walls; thin walls = inner + ramped), in landblock metres; walls as `moveTo(a) lineTo(b)` using the cell's precomputed `a`/`b`. Cells bucketed into a 24 m grid by bounds (a cell spanning buckets goes in each; dedupe per frame with a frame stamp, no Set allocation).
  - Draw: `ctx.setTransform` once (translate to centre, scale ppm*dpr with y flipped to match `projectBlip`'s dx-east/dz-south screen convention, rotate by heading, translate by -px,-py); visit only buckets intersecting the view square's bounding circle (radius `half*SQRT2/ppm`); per layer in `map.layers` order, skip when `layerTint` is `'hidden'`; fill ground, fill stairs, stroke walls (lineWidth `max(0.5, 1/(ppm*dpr))` and `max(0.3, 1/(ppm*dpr))` metres); style changes batched per layer and kind; restore the transform.

- [ ] **Step 1: Failing tests** (stub ctx recording calls; stub `makePath` recording segments):
  - `wall segments keep their true angle`: a cell with one 45-degree standing polygon produces a path whose single segment runs from `pts[a]` to `pts[b]` (assert both endpoints, so no axis snapping).
  - `draws only cells in view`: synthetic 4,000-cell map (64x63 grid of 10 m cells, one floor poly each); with `ppm = 90/75`, `half = 90` at the grid centre, `draw` returns fewer than 400 and more than 0. Mutation-prove: make the bucket query return every bucket, test fails.
  - `hidden layers are skipped`: cells 30 m above the player draw nothing (`layerTint` hidden).
  - `transform set once per draw`: exactly one `setTransform` before paths and one reset after.
  - `no allocation per draw`: two consecutive draws create no new paths (`makePath` call count unchanged after construction).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `"Radar: culled Path2D dungeon layer from the dungeon map model"`

### Task 4: Weapon range ring rule

**Files:**
- Modify: `packages/shared/src/combat/MissileRange.ts` (add next to `appraisedMissileVelocity`)
- Create: `ui/radar/weaponRing.ts`
- Test: `tests/verify-square-radar-weapon-ring.ts`

**Interfaces:**
- Produces:
  - `export function missileVelocityKnown(maxVelocity: number, estimated: number | boolean = 0): boolean` (false exactly when `appraisedMissileVelocity` would substitute the stand-in).
  - `export interface WeaponProfileRaw { maxVelocity: number; estimated: number }`
  - `export const RING_DEFAULT_METERS = 75;`
  - `export function wieldedMissileGuid(equipped: readonly EquippedItem[]): number | null` (a launcher or thrown weapon in the missile slot: `slot & EquipMask.MissileWeapon`, same test as `ui/CombatAmmoCount.ts:36-39`).
  - `export function weaponRingMeters(equipped: readonly EquippedItem[], profiles: ReadonlyMap<number, WeaponProfileRaw>): number`
  - `export function appraisalToRequest(equipped: readonly EquippedItem[], profiles: ReadonlyMap<number, WeaponProfileRaw>, requested: Set<number>): number | null` (returns the guid once, adds it to `requested`; null when none needed).

- [ ] **Step 1: Failing tests:** bow with profile `{maxVelocity: 24, estimated: 0}` -> `getMaxMissileRange(24)`; bow with `{1.0, 0}` -> 75; bow with `{0, 0}` -> 75; bow with `{5.45, 1}` -> `getMaxMissileRange(5.45)`; sword only -> 75; nothing wielded -> 75; bow without a profile -> 75 and `appraisalToRequest` returns its guid once, then null on the second call; swap bow A -> sword -> bow A returns null (already requested), bow B returns B.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `"Radar: weapon range ring rule"`

### Task 5: Square radar window

**Files:**
- Create: `ui/radar/SquareRadar.ts`
- Modify: `ui/GameUI.ts` (radar block in `renderHUDSteps` `:12430-12633`, `drawRadar` `:13831`, `radarObjectUnderMouse` `:13926`, `onRadarMouseMove` `:13931`, `updateRadarLockedStatus` `:13780`)
- Modify: `era/EraFeatures.ts` (`EraClientRules` `:423`, eor rules `:1267`, 1999 rules `:1349`)
- Modify: `ui/HUD.ts:159` (use `RadarDot` from `RadarBlips.ts` instead of the inline duplicate type)
- Test: `tests/verify-square-radar-window.ts` (`// @vitest-environment happy-dom`)

**Interfaces:**
- Consumes: Tasks 1-4.
- Produces:
  - `EraClientRules.squareRadar: boolean` (true for eor, false for ac1999).
  - `export interface SquareRadarFrame { dots: readonly RadarDot[]; headingRad: number; selectedGuid: number; ringMeters: number; dungeon: { layer: DungeonRadarLayer; px: number; py: number; pz: number } | null; coordsText: string | null }`
  - `export class SquareRadar { constructor(host: HTMLElement, deps: { storage: Storage; loadGeometry(): FloatyWindowState; saveGeometry(s: FloatyWindowState): void; isLocked(): boolean; toggleLock(): void; onSelect(guid: number): void; onHover(name: string | null, clientX: number, clientY: number): void; makeCanvas?: (w: number, h: number) => HTMLCanvasElement }); get viewRadius(): number; draw(f: SquareRadarFrame): void; setLocked(locked: boolean): void; dispose(): void; }`
  - Zoom stored at localStorage key `dw.radar.viewRadius` (account scope follows the existing floaty-geometry scope key).

- [ ] **Step 1: Failing tests:**
  - wheel over the radar with `deltaY: 100` changes `viewRadius` to 86.25, stores it, and calls `preventDefault`; a new instance reads it back.
  - grip drag by (-60, +10) from size 180 at `left: 1000` gives size 240, left 940, top unchanged, and calls `saveGeometry` with `{x: 940, y: 0, w: 240, h: <240 + strip>}`; drag beyond limits clamps to 120 / 480 and stays on screen.
  - `setLocked(true)` hides the grip and the move icon's drag does nothing; wheel still zooms.
  - `draw` with a dot at the corner distance hits it with `mouseup` within `RADAR_BLIP_HOVER_DIST_SQ` and calls `onSelect(guid)`.
  - changing `window.devicePixelRatio` from 1 to 2 and drawing again doubles the canvas backing store; the click at the same CSS position still selects the same guid.
  - two consecutive `draw` calls with the same frame allocate no new sprites (spy on `makeCanvas`).
  - ring: `ringMeters: 52` at `viewRadius 75`, size 180 strokes an arc of radius `52 * 90 / 75` CSS px (record `arc` on the stub ctx).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement `SquareRadar`.** DOM: frame div (2px border `#8a7235`, fill `rgba(10,16,24,0.88)`), square canvas, coordinate strip below (shown only when `coordsText` is non-null, keeping today's `radarCoordinates` era feature and show-coords behaviour), padlock top-left and move icon top-right reusing today's elements and handlers moved from GameUI, grip bottom-left. Draw order: clear, dungeon layer, FOV lines, ring (dashed, `#7fd6ff` at 0.55), dots via sprites, selected box, player marker, compass letters (canvas text or the existing DOM tokens repositioned with `compassEdgePoint`; builder's choice, but no per-frame DOM layout thrash: only write `style` when a position changed by >= 0.5 px). Hit list reused across frames (preallocated array, length reset).
- [ ] **Step 4: GameUI wiring.** In `renderHUDSteps`, when `eraRules.squareRadar`, mount `SquareRadar` into `#hud-radar` (default geometry `{ top: 0, right: 0 }`, saved geometry via `getFloatyWindowGeometry(RADAR_WINDOW_ID)`, saving via `persistFloatyWindowGeometry` with w/h) and skip the disc, canvas and DOM compass creation; otherwise run today's block unchanged. `drawRadar`, `radarObjectUnderMouse`, `onRadarMouseMove`, `updateRadarLockedStatus` delegate to `SquareRadar` when present. Existing radar tests in `tests/verify-radar-*.ts` that pin the old disc must be run under the 1999 era or updated to the square radar, never deleted; list each changed test in the commit message.
- [ ] **Step 5: Run the new test and all radar tests:** `timeout -k 30 900 npm run test:file -- tests/verify-square-radar-window.ts tests/verify-radar-*.ts tests/verify-webac11-radar-1999.ts tests/verify-hud-overview-vitals-radar.ts tests/verify-core17j-radar-coord-plate.ts tests/verify-show-coords-by-radar.ts tests/verify-uihidden-pick-and-radar.ts`; expect PASS.
- [ ] **Step 6: Commit** `"Radar: square resizable zoomable radar window (eor era)"`

### Task 6: main.ts wiring, dungeon lifecycle, ring, perf bucket

**Files:**
- Modify: `main.ts` (feed `:22541-22560`, `updateHUD` call `:22579-22580`, identify response `:13129-13143`, radar click `:21056-21067`)
- Modify: `telemetry/MainThreadCost.ts:22-42`
- Create: `ui/radar/radarDungeonTracker.ts`
- Test: `tests/verify-square-radar-wiring.ts`

**Interfaces:**
- Consumes: Tasks 3, 4, 5; `createUbMapHost` dungeon source (`ui/maps/ubMapHost.ts:58`), `ensureDungeon`, `buildDungeonMap`, `isDungeonCell`.
- Produces:
  - `export class RadarDungeonTracker { constructor(build: (landblock: number) => DungeonRadarLayer | null); update(cellId: number, cellFlags: number | null): DungeonRadarLayer | null; }` (returns the layer for the player's dungeon landblock, building it once per landblock entry; returns null and drops the old layer outdoors, in building interiors, or on a different landblock before the new one is built).
  - `FRAME_PHASES` gains `'radar'` immediately before `'hud'`; main.ts marks it around the feed build and the radar draw so the HUD bucket no longer contains them.

- [ ] **Step 1: Failing tests** for `RadarDungeonTracker`: outdoor cell -> null, builder not called; dungeon cell in lb A -> builds once over many updates; building interior (SeenOutside flags) -> null; move to dungeon lb B -> old layer not returned, B built once; back to A -> A rebuilt (no stale cache from B). And for the feed: with the square radar, `radarFeedCtx.range` equals `feedRangeFor(viewRadius)` indoors and outdoors (no 25 m switch), while `radarRangeFor(true)` still returns 25 (speech/tell untouched). Update `tests/verify-first-minute-main-thread-cost.ts` if it pins the phase tuple.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** the tracker and wiring:
  - Feed range: `feedRangeFor(squareRadar.viewRadius)` when the square radar is mounted, else today's `radarRangeFor(isIndoors)`.
  - Raw weapon profiles: at the identify response, store `{ maxVelocity, estimated }` from `weaponProfile` in a `Map<number, WeaponProfileRaw>` keyed by guid before `appraisedMissileVelocity` is applied; each frame `appraisalToRequest(...)` and, if a guid comes back, the quiet appraisal pattern; `ringMeters = weaponRingMeters(...)`.
  - Dungeon: on cell change call `tracker.update(cellId, flags)`; the builder calls `host.ensureDungeon(lb)` then `buildDungeonMap` then `new DungeonRadarLayer(map)`. Player landblock-local position from `movementSync?.lastSentFrame` as agent `self()` does (`main.ts:18785-18792`). If a build takes over 8 ms on the largest local dungeon, defer it with `requestIdleCallback` (radar draws without the map until ready) and note the measured time in the PR.
  - `framePhases.mark(PHASE.radar)` around feed + draw.
- [ ] **Step 4: Run new and touched tests, expect PASS;** then full suite `timeout -k 30 1800 npm test`.
- [ ] **Step 5: Commit** `"Radar: wire square radar feed, dungeon map lifecycle, weapon ring, radar cost bucket"`

### Task 7: Perf gate and visual verification

**Files:**
- Modify: `tools/perf-profile.ts` (add `--cmd "<admin command>"` replacing the hardcoded `@telepoi Holtburg` at `:36` when given, same shape as `tools/perf-park.ts`)
- Create: `docs/superpowers/specs/2026-12-04-radar-redesign-results.md` (measurements)

- [ ] **Step 1:** Tier 0: `npx tsx tools/draw-census.ts --check` (radar is HUD, expect no change; record the result).
- [ ] **Step 2:** Tier 1, own pinned worktree, `PERF_ACCOUNT`, background with a 15 min budget, one live run at a time: `tools/perf-profile.ts --secs 6 --throttle 4 --yaw 210` at Holtburg and with `--cmd "@teleloc <largest local dungeon>"`, radar at 480 px, zoom 200 m, before (origin/main) and after. Read the `radar` bucket. Pass = mean < 0.5 ms and p95 < 1 ms after. Over budget: stop and report, do not land.
- [ ] **Step 3:** Screenshots, noon and night, outdoors and in a dungeon with angled walls, zoomed in (20 m) and out (200 m), locked and unlocked, 1999 era unchanged. Attach to the PR.
- [ ] **Step 4: Commit** `"Radar: perf-profile --cmd, measured results"`

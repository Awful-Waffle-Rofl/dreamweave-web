# Dungeon 3D View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A DreamWeave-only "Dungeon View" floaty window, opened from a 3D button on the square radar (and an unbound keybind), drawing the radar's own dungeon map as a 3D schematic with the player and the radar's pin decisions.

**Architecture:** The radar's already-built `DungeonMap` gains per-point z (`zs`); a pure mesh builder turns it into per-floor triangle buffers in time slices; a small dedicated WebGL renderer in the window draws only when something changed, driven from the existing game frame (no second rAF loop). All new code lives in `packages/renderer/src/dreamweave/dungeon3d/`; upstream files get small guarded hooks.

**Tech Stack:** TypeScript, three.js ^0.186.1 (colour management on by default), vitest + happy-dom, `tests/_harness/stubGl.ts` `createStubRenderer`.

**Spec:** `docs/superpowers/specs/2026-12-07-dungeon-3d-view-design.md` (read it; the approved mockup is `/home/danie/repos/dw-dungeon3d-mockup/index.html`, a behaviour reference only: its r128 colours, per-draw allocations and permanent rAF loop are NOT to be copied).

## Global Constraints

- Repo rules in `CLAUDE.md` apply: ASCII hyphens only; DreamWeave code under `dreamweave/`, upstream files touched only by small hooks guarded by `isDreamWeave()`; run `npx tsc -p tsconfig.json --noEmit` before every commit; vitest single files with `ACJS_TEST_LOCK=0 timeout -k 30 600 npx vitest run <file>`; no new tests that read source text (`tests/verify-test-suite-hygiene.ts`).
- Coordinates: dungeon map is landblock-local x east, y north, z up. Scene mapping is exactly `toScene(x,y,z) = (x, z, -y)` from `dungeonFrame.ts`; no task inlines its own copy.
- Heading is compass radians, 0 = north, clockwise; scene forward = `(sin h, 0, -cos h)`.
- Floor buckets come only from `layerOf` (`ui/maps/dungeonMapModel.ts:58`); "Floor 1" is the TOP floor.
- Colours: radar `DUNGEON_*` (`ui/radar/DungeonRadarLayer.ts:78-82`), `PIN_COLORS` (`dreamweave/pins/pinPlacement.ts:9`), `QUEST_PIN_COLOR` (`dreamweave/quests/questPin.ts:11`), `NAV_COLOR` (`dreamweave/nav/navWaypoint.ts:28`); player teal `#4fe3c1`.
- Camera values (spec): open at pitch 45 deg, distance 48 m, yaw = -heading, Follow on; pitch clamp 10..89 deg; distance clamp 10..180 m; wheel factor 1.12 per notch; zoom toward cursor only when not following.
- Persistence: localStorage only, key `dw.dungeon3d.window:<scope>` (scope = `gameUI['floatyChatScope']`); stores left, top, width, height, dist, pitch, floorMode. Yaw, target and Follow reset on every open (orchestrator call). Never a server WindowID, never snap registration. Default size 520 x 440; z-index 13.
- Render only on change, at most every 33 ms, zero work while closed. Close disposes: `renderer.dispose()`, `canvas.dataset.acIntentionalLoss = '1'`, `renderer.forceContextLoss()` (pattern `effects/PortalSpaceRenderer.ts:431-447`).
- Player-facing text: window title "Dungeon View"; sub-header "Floor N of M"; buttons "Follow me", "My floor only", "Reset view"; quest-outside note "Quest pin is outside this dungeon"; pin labels "<name> - <d> m" plus " (above)" / " (below)"; player label "You"; keybind name "Toggle dungeon 3D view".

## Review Focus

1. Right-drag, middle-drag or wheel in the view leaking to `CameraController` (bound to `document.body`, treats any CANVAS press as world: `scene/CameraController.ts:1024-1031,1138-1141`) and starting mouse-look / pointer lock. Expect: the game never reacts. Test in Task 5.
2. `RadarDungeonInput.update` returning null for a frame while a cell's flags load (`ui/radar/radarDungeonTracker.ts:177-179`). Expect: window stays open; only the tracker's `release` closes it. Test in Task 6.
3. Repeated open/close leaking WebGL contexts (browser cap 16). Expect: each close releases its context. Test in Task 5 (20 cycles).
4. Opening the window in the largest dungeon (0x00D1: 19,523 polys, ~35k triangles). Expect: no long task; mesh built in slices. Test in Task 4.
5. HUD re-render rebuilding the radar (`ui/GameUI.ts:13153-13157`) while the window is open. Expect: button re-mounted with the right pressed state; window unaffected. Test in Task 6.

---

### Task 1: Model keeps 3D points; tracker exposes the current layer

**Files:**
- Modify: `packages/renderer/src/ui/maps/dungeonMapModel.ts:146-153` (add `zs`), `packages/renderer/src/ui/radar/DungeonRadarLayer.ts:167` (`private readonly map` -> `readonly map`), `packages/renderer/src/ui/radar/radarDungeonTracker.ts` (add getter)
- Test: `tests/verify-dreamweave-dungeon3d-model.ts`

**Interfaces:**
- Produces: `DungeonMapPoly.zs: number[]` (one z per point, `zs.length === pts.length / 2`, same order as `pts`); `DungeonRadarLayer.map: DungeonMap`; `RadarDungeonTracker.current: DungeonRadarLayer | null` (the layer it holds, null while none).

- [ ] Step 1: Write failing tests: `zs.length === pts.length/2` for every poly of a synthetic two-cell map; a cell with a 90 deg orientation places a known vertex at the expected x,y,z; `poly.z` still equals the mean of `zs`; tracker `current` is null before build, the layer after, null after release. DAT-gated (`tests/_harness/dat.ts`): 0x00D1 total point count 73,923.
- [ ] Step 2: Run, expect FAIL.
- [ ] Step 3: Implement.
- [ ] Step 4: Run the new file plus every existing `tests/verify-square-radar-dungeon-*` and `tests/verify-ub-maps-perf*` file; all PASS. `tsc --noEmit` clean.
- [ ] Step 5: Commit.

### Task 2: Scene frame + orbit camera (pure)

**Files:**
- Create: `packages/renderer/src/dreamweave/dungeon3d/dungeonFrame.ts`, `packages/renderer/src/dreamweave/dungeon3d/orbitCamera.ts`
- Test: `tests/verify-dreamweave-dungeon3d-orbit.ts`

**Interfaces:**
- Produces:
```ts
// dungeonFrame.ts
export type V3 = { x: number; y: number; z: number };
export function toScene(x: number, y: number, z: number, out: V3): V3; // (x, z, -y)
export function floorOf(layers: readonly number[], z: number): { index: number; count: number }; // layers lowest-first (DungeonMap.layers keys); index 1 = top
export function floorRelation(pinZ: number, playerZ: number): 'same' | 'above' | 'below'; // via layerOf
// orbitCamera.ts
export interface OrbitState { tx: number; ty: number; tz: number; yaw: number; pitch: number; dist: number; follow: boolean }
export const ORBIT_DEFAULT_PITCH: number; // 45 deg in rad
export const ORBIT_DEFAULT_DIST = 48;
export function resetOrbit(s: OrbitState, p: V3, headingRad: number, keep?: { pitch: number; dist: number }): void;
export function orbitBy(s: OrbitState, dxPx: number, dyPx: number): void; // yaw -= dx*0.008, pitch += dy*0.006, clamped
export function panBy(s: OrbitState, dxPx: number, dyPx: number, viewH: number): void; // sets follow=false
export function zoomAt(s: OrbitState, notches: number, hit: V3 | null): void; // factor 1.12^notches, clamp; moves target toward hit only when !follow
export function followTo(s: OrbitState, p: V3): void; // no-op unless follow
export function cameraPosition(s: OrbitState, out: V3): V3;
```
- [ ] Step 1: Failing tests: `toScene(1,2,3)` -> `(1,3,-2)`; heading 0 places the camera at +Z of target at 45 deg / 48 m; heading pi/2 (east) places it at -X; pitch and dist clamps hold under huge inputs; `zoomAt` with `follow=false` keeps the hit point at the same screen ray (target-hit vector scales by new/old dist); `zoomAt` with follow ignores hit; `panBy` clears follow; `floorOf` on layers `[-12,-6,0]` at z=-6 -> `{index:2,count:3}`; `floorRelation` across a bucket boundary (z=2.9 vs 3.1) returns different buckets exactly where `layerOf` does.
- [ ] Step 2: Run, expect FAIL. Step 3: Implement (no allocation in `orbitBy/panBy/zoomAt/followTo/cameraPosition`). Step 4: PASS + tsc. Step 5: Commit.

### Task 3: Shared pin decisions

**Files:**
- Modify: `packages/renderer/src/dreamweave/pins/pinRadar.ts` (extract inline checks at `:31-35` and `:100-103` into predicates the append functions call)
- Test: `tests/verify-dreamweave-dungeon3d-pins.ts`

Note: open PR dreamweave-web#314 also edits `pinRadar.ts` (marker size). Keep edits to the extraction; do not touch drawing/sizes.

**Interfaces:**
- Produces:
```ts
export function pinShowsOnRadar(e: PinEntry, viewerCellId: number): boolean;
export function navShowsOnRadar(/* same inputs the nav append uses today */): boolean;
export interface DungeonPin { x: number; y: number; z: number; color: string; name: string; kind: 'pin' | 'quest' | 'nav' } // landblock-local x east, y north, z up
export function collectDungeonPins(out: DungeonPin[], feed: PinRadarFeed): { count: number; questOutside: boolean };
```
`collectDungeonPins` reuses `out` records (no allocation once warm); `questOutside` is true when a tracked quest pin exists but `questPinDecision(...).radar` excludes it for this landblock.
- [ ] Step 1: Failing tests over a table of feeds (outdoor viewer, indoor same landblock, indoor other landblock, hidden pin, other realm, quest in/out, nav in/out): `collectDungeonPins` returns exactly the names, colours and order `feedPinRadar` appends for the same feed; z is the pin's own z; `questOutside` as described; existing radar dot output unchanged (compare before/after on the same table).
- [ ] Step 2: FAIL. Step 3: Implement. Step 4: new file + existing `tests/verify-dreamweave-pins*`/quest-pin radar tests PASS, tsc. Step 5: Commit.

### Task 4: Sliced mesh builder (pure, no three)

**Files:**
- Create: `packages/renderer/src/dreamweave/dungeon3d/dungeonMesh.ts`
- Test: `tests/verify-dreamweave-dungeon3d-mesh.ts`

**Interfaces:**
- Consumes: Task 1 `zs`; Task 2 `toScene`.
- Produces:
```ts
export interface DungeonFloorMesh { floor: Float32Array; stairs: Float32Array; walls: Float32Array } // scene-space xyz triangles
export interface DungeonMeshSet { layers: number[]; byLayer: Map<number, DungeonFloorMesh> } // layers lowest-first
export function createDungeonMeshBuilder(map: DungeonMap): { step(timeRemaining: () => number): DungeonMeshSet | 'pending'; cancel(): void };
```
Fan-triangulate each poly; kinds wall/inner/ramped all go to `walls`; layer = the cell's layer. Each `step` stops when `timeRemaining()` < `SLICE_MIN_REMAINING_MS` (from dungeonMapModel).
- [ ] Step 1: Failing tests: triangles per kind = sum(n-2); positions equal `toScene` of the source points; a build sliced with a 0-ms budget after every poly equals a one-shot build byte for byte; `cancel` makes `step` return 'pending' forever; DAT-gated 0x00D1 completes and no single step processes more than its budget allows (fake clock).
- [ ] Step 2: FAIL. Step 3: Implement. Step 4: PASS + tsc. Step 5: Commit.

### Task 5: View (three) + Window (DOM)

**Files:**
- Create: `packages/renderer/src/dreamweave/dungeon3d/Dungeon3DView.ts`, `packages/renderer/src/dreamweave/dungeon3d/Dungeon3DWindow.ts`
- Test: `tests/verify-dreamweave-dungeon3d-window.ts`

**Interfaces:**
- Consumes: Task 2 orbit API; Task 4 `DungeonMeshSet`; Task 3 `DungeonPin`.
- Produces:
```ts
export interface Dungeon3DViewDeps { makeRenderer(canvas: HTMLCanvasElement): THREE.WebGLRenderer }
export class Dungeon3DView {
  constructor(canvas: HTMLCanvasElement, deps: Dungeon3DViewDeps);
  setMeshes(m: DungeonMeshSet | null): void; setPlayer(p: V3 /*landblock*/, headingRad: number): void;
  setPins(pins: readonly DungeonPin[], count: number): void; setFloorMode(m: 'ghost' | 'mine', currentLayer: number): void;
  resize(w: number, h: number, dpr: number): void; render(orbit: OrbitState): void; dispose(): void;
}
export interface Dungeon3DWindowDeps extends Dungeon3DViewDeps { parent: HTMLElement; scope: () => string; storage?: Storage; now: () => number }
export class Dungeon3DWindow {
  constructor(deps: Dungeon3DWindowDeps);
  readonly isOpen: boolean; open(headingRad: number, player: V3): void; close(): void;
  frame(input: { mesh: DungeonMeshSet | null; px: number; py: number; pz: number; headingRad: number; pins: readonly DungeonPin[]; pinCount: number; questOutside: boolean; floor: { index: number; count: number } }): void; // marks dirty only on change; renders when dirty and >= 33 ms since last render
  onClose?: () => void;
}
```
Visuals per spec/mockup: current floor opaque (floor 0.96, walls 0.88), others ghosted (0.16 / 0.07, depthWrite off) or hidden in 'mine'; player arrow + ring and pin beams/diamonds with `depthTest: false`; HTML labels positioned by projection; compass N marker. No allocation per frame. Input isolation on the window root: canvas `pointerdown` preventDefault + stopPropagation; root `mousedown` stopPropagation; `contextmenu` preventDefault; `wheel` preventDefault + stopPropagation (non-passive); `dblclick` recentre + Follow. Title-bar drag, CSS corner resize, clamp to parent on open; persist per Global Constraints.
- [ ] Step 1: Failing tests (happy-dom via `tests/_harness/dom.ts`, renderer via `createStubRenderer` injected through `makeRenderer`): open creates exactly one renderer; close calls dispose, sets `acIntentionalLoss`, then `forceContextLoss`, and 20 open/close cycles create 20 and release 20; two `frame` calls with identical input render once; a moved player renders again only after 33 ms (injected clock); no render while closed; geometry and dist/pitch/floorMode persist under `dw.dungeon3d.window:<scope>` and restore clamped to the parent; yaw resets from heading on reopen; a canvas `mousedown` (buttons 1, 2, 4) and a `wheel` inside the window never reach a `document.body` listener nor a real `CameraController` bound to body (no pointer-lock request); sub-header shows "Floor 2 of 3" and the quest-outside note; pin label text includes " (below)" for a lower floor.
- [ ] Step 2: FAIL. Step 3: Implement. Step 4: PASS + tsc. Step 5: Commit.

### Task 6: Controller, radar button, keybind, GameUI hook, main.ts wiring

**Files:**
- Create: `packages/renderer/src/dreamweave/dungeon3d/radarButton.ts`, `packages/renderer/src/dreamweave/dungeon3d/dungeon3dController.ts`
- Modify: `packages/renderer/src/ui/GameUI.ts:12869-12892` (one guarded hook `onSquareRadarBuilt?.(radar.root)` at the end of `buildSquareRadar`), `:29384-29390` (hide action unless DreamWeave + square radar); `packages/renderer/src/input/KeybindClientActions.ts` (`DUNGEON_3D_ACTION = 0x1000f007`, add to `CLIENT_KEYBIND_ACTIONS`, `CLIENT_ACTION_INPUT_MAP`, helper `dungeon3dHiddenKeybindActions(enabled)`); `packages/renderer/src/input/ActionDispatch.ts:126-131,251-254` (optional `toggleDungeon3d?()`); `packages/renderer/src/main.ts` (hoist the tracker at `:22294-22304` to a named const; add `dungeon3d?.onDropped()` to its release callback at `:22301`; after `:23478` call `dungeon3d.frame(...)` with `radarDungeonTracker.current?.map`, `radarDungeonInput.px/py/pz`, `radarHeadingRadians(cameraController)`, `pinRadarFeed`; `actionHost.toggleDungeon3d`; session end next to `worldMapSessionEnd` at `:7009`). No defaults in `EraKeymaps`.
- Test: `tests/verify-dreamweave-dungeon3d-controller.ts`; update `tests/verify-core17kbbagfa-keyboard-dialog.ts:196-204` count and `tests/verify-keybind-action-coverage.ts` per its pattern.

**Interfaces:**
- Consumes: Tasks 1-5.
- Produces:
```ts
export function mountDungeon3dButton(radarRoot: HTMLElement, onClick: () => void): { setVisible(v: boolean): void; setPressed(v: boolean): void; dispose(): void }; // bottom-right: right 6px, bottom 6px, z-index 12; label "3D"; stops click + mousedown bubbling
export interface Dungeon3DFrameInput { map: DungeonMap | null; px: number; py: number; pz: number; headingRad: number; pins: PinRadarFeed }
export class Dungeon3DController {
  constructor(deps: Dungeon3DWindowDeps & { schedule?: (fn: () => void) => void });
  attachRadar(root: HTMLElement): void; frame(input: Dungeon3DFrameInput, nowMs: number): void;
  toggle(): void; onDropped(): void; sessionEnd(): void;
}
```
Controller owns the mesh builder (starts lazily on first open for the current map; cancels on drop or map change), calls `collectDungeonPins` and `floorOf`, shows the button only while `map` is non-null, and NEVER closes on a null `map` alone (only `onDropped`/`sessionEnd`). `frame` does nothing beyond a null check while closed and the button state is unchanged.
- [ ] Step 1: Failing tests: button hidden until a map is present, shown after; toggle opens/closes and syncs pressed state; `onDropped` closes; a `frame` with `map: null` while open does NOT close; after `attachRadar` is called again on a new root (HUD rebuild) the button reflects the open state; mesh builder started only on first open and cancelled on `onDropped`; action `DUNGEON_3D_ACTION` dispatches `toggleDungeon3d`; action hidden in the keyboard config when not DreamWeave or not end-of-retail.
- [ ] Step 2: FAIL. Step 3: Implement + wire. Step 4: new + updated tests PASS; `npx tsc -p tsconfig.json --noEmit`; `npx vitest run tests/verify-orphan-imports-dropped.ts`; `timeout -k 30 600 npx tsx tools/draw-census.ts --check` unchanged. Step 5: Commit.

---

## Parallelism

Wave 1: Tasks 1, 2, 3 (independent files). Wave 2: Task 4 (needs 1, 2). Wave 3: Task 5 (needs 2, 4). Wave 4: Task 6. Then whole-branch code review, full-suite failing-set comparison against a clean `origin/main` baseline (repo CLAUDE.md), PR (`--repo Awful-Waffle-Rofl/dreamweave-web --base main`), owner live check in Holtburg Dungeon 0x01F6.

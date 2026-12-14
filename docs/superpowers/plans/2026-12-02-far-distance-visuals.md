# Far-Distance Visuals Implementation Plan

> **Superseded by C4-fg (2026-12-14):** `RetailFog` and three's `scene.fog` are deleted; fog is the three-free record `packages/world-geom/src/records/skyLight.ts` (`skyFog`), read by acgl2's frame input. Text below that names them describes the pre-acgl2 design.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make long-distance outdoor views read as landscape instead of a pale flat band. On Low and
up: fog that takes its colour from the sky and reaches farther, and far terrain shaded from its
full-detail heights. On Medium and High: a low-poly horizon ring past the loaded terrain.

**Architecture:** Three Enhanced Graphics effects, each with a GfxEffects flag, an installer under
`packages/renderer/src/dreamweave/gfx/<name>/` registered in `install.ts`, and its own gfx-ab table:
`haze` (C+), `farShading` (D) and `horizon` (F). Retail code gets only inert hooks (a fog-extension
callback on SkyboxRenderer, an option on the terrain LOD builder, a read-only landblock reader). With
the hooks unset, Classic runs exactly today's code path.

**Tech Stack:** TypeScript, three.js (r186), vitest (`tests/verify-*.ts`), gfx-ab (`tools/gfx-ab.ts`),
measure-perf (`tools/measure-perf.ts`).

**Spec:** `docs/superpowers/specs/2026-12-02-far-distance-visuals-design.md`. Read it first,
including "Resolved after the builder check".

## Global Constraints

- **Classic stays pixel-identical to today.** gfx-ab's base table `classic@end` row passes on every PR.
- **Flags by tier:**
  - `haze` and `farShading`: Low, Medium, High.
  - `horizon`: Medium and High only (owner).
  - All three are off on Classic.
- **Fog-end targets:** Low 3000 m, Medium 4500 m, High 6000 m. The fog start scales by
  `retailNear * newFar / retailFar`.
- **The fog end never exposes the grid edge:**
  - With the ring: `min(target, ringOuterM - MARGIN_M)`.
  - Without the ring: `min(target, max(retailFar, drawDistanceBlocks * 192 - MARGIN_M))`.
  - `MARGIN_M = 192` (my call).
- **An environs override wins:** the extension blends out by `overrideTransition`, and at 1 the
  override's near, far and colour apply unchanged.
- **Easing:** changes to the effective fog end and far plane ease over 1.0 s.
- **The fog curve stays `RetailFog`'s linear range fog;** only its colour and distances change.
- **Pass bar per effect (4080, `measure-perf --gpu`):**
  - At most +0.5 ms GPU at draw distance 8, and at most +1 ms at 15.
  - The owner's look review before the PR leaves draft.
- **Process:**
  - Every test command carries a ceiling: `timeout -k 30 <budget> npx vitest run <file>`.
  - Typecheck with `timeout -k 30 600 npx tsc --noEmit -p .` at the root.
  - Each of the three PRs states its CI-time impact in the body (dw-web CI budget).
- **PR shape:** one PR per effect, in order haze, farShading, horizon, each a draft from its own
  branch off origin/main. The fork `CLAUDE.md` "Enhanced graphics" section applies.

## Plan deviation from the spec (needs the owner's word before Task 8)

The spec chose, for D, "a small normal texture per far block, sampled in place of vertex normals".
Recon shows that only works per pixel:
- Low and Medium light terrain per vertex. Per-pixel lighting exists only on High (the `smoothing`
  step, `dreamweave/gfx/smooth/index.ts`).
- That file records 13 of WebGL2's 15 varyings already taken.

A normal texture would therefore change nothing on Low or Medium. **This plan builds D as
`farShading`: far-block vertex normals taken from the FULL-resolution height grid at each coarse
vertex.** This is CPU work at block build, with zero per-frame cost, on every tier from Low.
- It restores the true slope at every coarse vertex.
- Relief finer than the coarse vertex spacing (up to 192 m at reduction 8) stays lost.
- A per-pixel normal-texture pass for High can follow as its own change if this is not enough.

## Review Focus

1. **Admin environs fog fires while haze is on** (red or black fog): the override's colour and
   distances must arrive exactly as retail, with its 20 s blend. Test in Task 3.
2. **A tier shed from High to Low mid-session:** the fog end eases (no pop), the far plane follows,
   and the ring hides only after the ease. Tests in Task 5 and Task 12.
3. **A custom draw distance on a tier without the ring** (High at 25, or Medium at 3): the fog end
   follows the effective draw distance, never past the grid edge. Test in Task 2.
4. **DisableDistanceFog on, or a sealed interior or dungeon:** haze is inert and the far plane is the
   retail 4000 m. Test in Task 5.
5. **The world edge:** the ring stops where there is no region data, and does not throw or draw
   garbage. Test in Task 11.

---

## PR 1: haze (C+)

### Task 1: `haze` flag

**Files:**
- Modify: `packages/renderer/src/dreamweave/gfx/contract.ts`
- Modify: `packages/renderer/src/dreamweave/gfx/GfxSettings.ts`
- Test: `tests/verify-dreamweave-gfx-settings.ts`
- Test: `tests/verify-dreamweave-gfx-seam.ts`

**Interfaces:**
- Produces: `GfxEffects.haze: boolean`, false in `NO_EFFECTS`, on in `LOW` (so also Medium and High).

- [ ] **Step 1: Write the failing test.** In verify-dreamweave-gfx-settings: `presetEffects('low').haze === true`,
  `presetEffects('high').haze === true`, `presetEffects('classic').haze === false`, `NO_EFFECTS.haze === false`.
- [ ] **Step 2: Run it and see it fail.**
  `timeout -k 30 300 npx vitest run tests/verify-dreamweave-gfx-settings.ts`. Expected: FAIL (property missing).
- [ ] **Step 3: Implement.** Add `haze` to the `GfxEffects` interface, with a doc line, and to
  `NO_EFFECTS`. Append `'haze'` to `LOW` in GfxSettings.ts. Update any seam-test effect-key snapshot
  that lists every key.
- [ ] **Step 4: Run the settings and seam tests and see them pass.**
  `timeout -k 30 300 npx vitest run tests/verify-dreamweave-gfx-settings.ts tests/verify-dreamweave-gfx-seam.ts`.
  Expected: PASS.
- [ ] **Step 5: Commit.** Message: `gfx: haze flag (Low and up)`.

### Task 2: fog reach math and shared far state

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/haze/fogReach.ts`
- Test: `tests/verify-dreamweave-gfx-haze.ts`

**Interfaces:**
- Produces:
  - `HAZE_FOG_TARGET_M: Readonly<Record<'low' | 'medium' | 'high', number>>`, equal to
    `{ low: 3000, medium: 4500, high: 6000 }`.
  - `MARGIN_M = 192`.
  - `effectiveFogEnd(i: { retailFar: number; target: number; drawDistanceBlocks: number; ringOuterM: number | null }): number`
  - `scaledFogNear(retailNear: number, retailFar: number, newFar: number): number`
  - `farPlaneFor(fogEnd: number): number`, which returns `Math.max(4000, fogEnd + MARGIN_M)`.
  - `class FogEase { constructor(seconds = 1.0); set(target: number): void; step(dt: number): number; get value(): number; snap(v: number): void }`,
    a linear move toward the target at `|target - start| / seconds` per second.
  - `farState: { ringOuterM: number | null }`, a mutable module singleton. The horizon effect writes
    it (Task 12); haze reads it.

- [ ] **Step 1: Write the failing tests.**
  - `effectiveFogEnd` with retailFar 2400 in every case:

    | target | draw distance | ringOuterM | expected |
    |---|---|---|---|
    | 3000 | 8 | null | 2400 |
    | 6000 | 15 | 6384 | 6000 |
    | 6000 | 15 | null | 2688 |
    | 6000 | 25 | null | 4608 |
    | 4500 | 3 | null | 2400 |

  - `scaledFogNear(150, 2400, 6000) === 375`.
  - `farPlaneFor(2400) === 4000` and `farPlaneFor(6000) === 6192`.
  - `FogEase`: from 2400, `set(6000)`, `step(0.5)` gives 4200, `step(0.6)` gives 6000 (clamped).
- [ ] **Step 2: Run and see it fail.** `timeout -k 30 300 npx vitest run tests/verify-dreamweave-gfx-haze.ts`.
  Expected: FAIL (module missing).
- [ ] **Step 3: Implement `fogReach.ts`** to the signatures above.
- [ ] **Step 4: Run and see it pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `gfx haze: fog reach math`.

### Task 3: fog-extension hook on SkyboxRenderer

**Files:**
- Modify: `packages/renderer/src/effects/SkyboxRenderer.ts` (`fogTick`, about lines 1600-1650)
- Test: `tests/verify-dreamweave-gfx-haze.ts`

**Interfaces:**
- Produces:
  - `export type FogExtension = (retail: { near: number; far: number }) => { near: number; far: number }`
  - `SkyboxRenderer.setFogExtension(ext: FogExtension | null): void`
- In `fogTick`:
  - Compute the keyframe near and far as today.
  - Apply `ext` to the KEYFRAME values, before the override blend.
  - Then run the existing override blend unchanged. At transition 1 the override's values replace
    everything, exactly as now.

- [ ] **Step 1: Write the failing tests.** Drive a SkyboxRenderer the way `tests/verify-decomp-sky-environs-ticks.ts` does.
  - (a) With no extension, `fog.near` and `fog.far` equal today's for a fixed keyframe and time.
  - (b) With an extension returning `{ near: 375, far: 6000 }` and no override, `fog.far === 6000`.
  - (c) With the same extension and an override at transition 1, the fog equals the override's
    `fogMin` and `fogMax` exactly.
  - (d) At transition 0.5, `fog.far === 6000 - (6000 - ovr.fogMax) * 0.5`.
- [ ] **Step 2: Run and see (b) to (d) fail.** `timeout -k 30 300 npx vitest run tests/verify-dreamweave-gfx-haze.ts`.
- [ ] **Step 3: Implement** the field, the setter and the one call site.
- [ ] **Step 4: Run it, plus `tests/verify-decomp-sky-environs-ticks.ts` and `tests/verify-retail-fog-linear-range.ts`,
  and see all pass.**
- [ ] **Step 5: Commit.** Message: `sky: inert fog-extension hook (unset = retail)`.

### Task 4: world env accessors

**Files:**
- Modify: `packages/renderer/src/dreamweave/gfx/env.ts`
- Modify: `packages/renderer/src/main.ts` (the `createGfxWorldEnv({` call, about line 22646)
- Test: `tests/verify-dreamweave-gfx-seam.ts`

**Interfaces:**
- Produces new `GfxWorldEnv` members, each with a `NULL_ENV` default:

  | Member | NULL_ENV default |
  |---|---|
  | `camera(): THREE.PerspectiveCamera \| null` | `null` |
  | `effectiveDrawDistance(): number` (the adapted value passed to `terrainManager.setLoadRadius`, main.ts about line 3241) | `8` |
  | `fogHost(): { setFogExtension(ext: FogExtension \| null): void } \| null` (the SkyboxRenderer) | `null` |
  | `distanceFogEnabled(): boolean` (false while DisableDistanceFog nulls `scene.fog`) | `true` |
  | `mapView(): boolean` (`sceneManager.isFogSystemDisabled`) | `false` |

  `GfxWorldEnvSources` gains the matching structural fields. Keep the last applied draw distance in
  a main.ts variable that `applyLandscapeDrawDistance` writes.

- [ ] **Step 1: Write the failing test.** In the seam test, `createGfxWorldEnv` built from plain-object
  sources returns each new member's value, and `NULL_ENV` returns the defaults above.
- [ ] **Step 2: Run and see it fail.** `timeout -k 30 300 npx vitest run tests/verify-dreamweave-gfx-seam.ts`.
- [ ] **Step 3: Implement** the env members and the main.ts wiring.
- [ ] **Step 4: Run the test and the typecheck, and see both pass.**
- [ ] **Step 5: Commit.** Message: `gfx env: camera, draw distance, fog host, fog/map-view state`.

### Task 5: haze reach installer (fog end and far plane)

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/haze/index.ts`
- Modify: `packages/renderer/src/dreamweave/gfx/install.ts` (register `installHaze`, as `installSkyDetail` is)
- Test: `tests/verify-dreamweave-gfx-haze.ts`

**Interfaces:**
- Consumes: Task 2's `effectiveFogEnd`, `scaledFogNear`, `farPlaneFor`, `FogEase`, `farState` and
  `HAZE_FOG_TARGET_M`; Task 4's env.
- Produces: `installHaze(rt: GfxRuntime): void`, and a debug info `haze` that reports
  `{ on, target, fogEnd, far }`.

**Behaviour:**
- On `effects.haze`, while `distanceFogEnabled()`, outdoors (`!sealedInterior()`) and
  `!mapView()`: set a fog extension that maps the retail `{ near, far }` to
  `{ near: scaledFogNear(near, far, eased), far: eased }`.
  - The target is `effectiveFogEnd` with the ACTIVE tier's target.
  - The target is read from `effects` through the active preset. The installer needs the active
    preset: take it from `rt` if it exposes one, otherwise from the controller passed in at install,
    as the other installers do.
- A per-frame hook steps the ease and sets `camera.far = farPlaneFor(eased)`, calling
  `updateProjectionMatrix` only when the value changed.
- Off, or any guard false: ease back to retail, then `setFogExtension(null)` and set `camera.far`
  back to exactly 4000.
- `NO_EFFECTS` (Classic or uninstall): snap, clear the extension, and restore 4000 immediately.

- [ ] **Step 1: Write the failing tests.** Use a fake fog host, camera and env.
  - (a) `NO_EFFECTS` leaves no extension and `camera.far === 4000`.
  - (b) High with haze, draw distance 15, `farState.ringOuterM = 6384`: after 1.0 s of frames,
    `camera.far === 6192` and the extension maps `{ 150, 2400 }` to `{ 375, 6000 }`.
  - (c) A shed High to Low: halfway through, far is between the two values; at the end the fog end
    is 2400 and `camera.far` is 4000.
  - (d) `distanceFogEnabled()` false: the extension is cleared and far is 4000 after the ease.
  - (e) `sealedInterior()` true: the same as (d).
  - (f) Back to `NO_EFFECTS` from (b): far is 4000 in the same frame.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement `installHaze`.**
- [ ] **Step 4: Run and see them pass.** Also run `tests/verify-dreamweave-gfx-pipeline.ts`.
- [ ] **Step 5: Commit.** Message: `gfx haze: longer fog by tier, eased, far plane follows`.

### Task 6: sky-matched haze colour

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/haze/probe.ts`
- Create: `packages/renderer/src/dreamweave/gfx/haze/shader.ts`
- Modify: `packages/renderer/src/effects/RetailFog.ts`
- Modify: `packages/renderer/src/dreamweave/gfx/haze/index.ts`
- Test: `tests/verify-dreamweave-gfx-haze.ts`
- Test: `tests/verify-retail-fog-linear-range.ts`

**Interfaces:**
- Produces:
  - `RetailFog` fragment chunk: the linear-mix line uses `DW_FOG_COLOR`, defined as `fogColor` unless
    already defined (`#ifndef DW_FOG_COLOR` / `#define DW_FOG_COLOR fogColor`). Classic expands to
    today's text.
  - `class HazeProbe { constructor(size = 16); update(renderer: THREE.WebGLRenderer, skyRoot: THREE.Object3D, at: THREE.Vector3): void; get texture(): THREE.CubeTexture; dispose(): void }`
    - It renders ONLY `skyRoot` (`renderer.render(skyRoot, cubeCamera)`) into a 16 px cube render
      target.
    - `skyRoot` is the root holding every sky layer: `env.skyObjects()`, plus the Veil's object if
      it lives outside that group. Check where `sky/index.ts` adds it, and pass both if needed.
  - `HAZE_STEP`: a `RetailShaderStep` with `compile: { effect: 'haze' }` for the landscape and object
    kinds. It defines `DW_FOG_COLOR` as
    `mix(fogColor, textureLod(dwHazeCube, dwHazeDir(), 0.0).rgb, dwHazeK * dwHazeOn)`.
  - `dwHazeDir()` is `normalize(vec3((dwViewToWorld * normalize(-vViewPosition)).x, HAZE_DIR_Y, ...z))`,
    with `HAZE_DIR_Y = 0.05`, so lookups stay at the horizon band.
  - Uniforms: `dwHazeCube`, `dwHazeK` (0.6, my call, tune by eye), `dwHazeOn`, and `dwViewToWorld`,
    a mat3 set per frame from `camera.matrixWorld`. No new varying.
- **Refresh:** the probe updates in a `before` frame hook at most once per second, and immediately
  when the time of day jumps by more than 0.01 or the day group changes.
- **The seam where land meets sky:** leave the scene background and the gradient-sphere colour as
  they are, and check the seam in Task 7's captures. If a seam shows, set the gradient sphere's
  `bottomColor` to the probe's mean horizon colour.

- [ ] **Step 1: Write the failing tests.**
  - (a) `patchFogFragment` output, with no `DW_FOG_COLOR` defined, compiles to the same mix as today.
    Assert that the text has the `#ifndef` default and that the old line's semantics hold, the way
    verify-retail-fog-linear-range checks.
  - (b) The registry compiles `HAZE_STEP` only when the chosen effects have `haze`; with Low's
    effects `compiledIds` includes it, and with `NO_EFFECTS` it does not.
  - (c) `HazeProbe.update` calls `renderer.render` with `skyRoot` as the scene argument. Assert with
    a recording fake renderer.
  - (d) A probe refresh is rate-limited: 10 frames in 0.5 s give 1 render, and a time-of-day jump
    forces 1 more.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement** the probe, the step, the uniforms and the wiring in `installHaze`.
- [ ] **Step 4: Run the haze, retail-fog, seam and pipeline tests, plus the typecheck, and see all
  pass.**
- [ ] **Step 5: Commit.** Message: `gfx haze: fog colour from the sky in the view direction`.

### Task 7: gfx-ab table, GPU verification, PR

**Files:**
- Create: `tools/lib/gfx-ab-expect/far.ts`
- Modify: `tools/lib/gfx-ab-expect/index.ts`
- Modify: `tools/lib/gfx-ab-expect/types.ts`
- Modify: `tools/lib/gfx-ab-lib.ts`
- Modify: `tools/gfx-ab-lib.selftest.ts`

**Interfaces:**
- Produces:
  - Scene `far-hill`: `@teleloc 0xAAB10027 [96 144 126] 1 0 0 0`, `timeOfDay: 0.5`,
    `look: { az: 80, alt: -2, hfov: 90 }` (the spike's vantage 1).
  - Scene `far-hill-sunset`: the same, with a non-Sunny day group pinned at about t 0.74. Pick the
    group where the spike's Sunny captures could not show a sunset, and record which one.
  - Variant `fx:haze-probe`: haze on with debug `hazeProbe`, which makes `DW_FOG_COLOR` flat magenta.
  - Expect table `far`, with rows:
    - `fx:haze` vs `fx:haze-probe` differs on `far-hill` (the colour patch reaches far terrain).
    - `fx:none` vs `fx:haze` differs on `far-hill`.
    - The base table's `classic@end` row.
  - The `minPctOver` floors are set from the first measured run, with the measurement recorded in a
    comment the way `skydetail.ts` does.

- [ ] **Step 1: Write the failing selftest.** `variantSpec('fx:haze-probe')` returns haze-only effects
  with `debug.hazeProbe`, and `EXPECT_TABLES.far` exists. Run
  `timeout -k 30 300 npx tsx tools/gfx-ab-lib.selftest.ts` and see it fail.
- [ ] **Step 2: Implement the table and variant,** then rerun the selftest and see it pass.
- [ ] **Step 3: Run gfx-ab on the GPU.** Follow the route in
  `~/.claude/projects/-home-<user>-repos-ACE/memory/reference_headless_screenshot_via_windows_edge.md`
  and `reference_dw_web_perf_tools_on_windows.md`. Run `npx tsx tools/gfx-ab.ts --expect far`.
  Expected: every row PASS, Classic identical. Record the `minPctOver` measurements.
- [ ] **Step 4: Run measure-perf `--gpu`** at draw distance 8 and 15, before (origin/main) and after,
  n >= 5 each. Expected: GPU frame-time delta at most +0.5 ms at 8 and at most +1 ms at 15.
- [ ] **Step 5: Check overlay flicker.** In a `far-hill` capture at High, look for flicker on distant
  road and blend overlays across 10 consecutive frames. If present, lower the High target in
  `HAZE_FOG_TARGET_M` and note why.
- [ ] **Step 6: Export captures for the owner.** Before and after per tier, with sunset included, to
  `/mnt/c/Users/<windows-user>/Documents/dw-far-haze-review/review.md`.
- [ ] **Step 7: Commit, push, and open a draft PR.** The body carries the perf numbers, the CI-time
  impact and the review path. The owner's look review comes before it leaves draft.

## PR 2: farShading (D, as revised above)

### Task 8: full-resolution normals on LOD meshes

**Files:**
- Modify: `packages/renderer/src/terrain/LandblockMesh.ts` (`buildLandblockLod`, about line 460)
- Test: `tests/verify-dreamweave-gfx-farshading.ts`

**Interfaces:**
- Produces:
  - `buildLandblockLod(landblock: LandblockData, lod: BlockLod, opts?: { fullResNormals?: boolean }): LandblockLodMesh`
  - `fullResGridNormals(landblock: LandblockData): Float32Array`, holding 81 unit normals in
    `x * 9 + y` order. Use the same face-normal and equal-weight rule as `buildGeometry`, with the
    same split directions (`computeCellSplitDir`).
  - With `fullResNormals`, the coarse vertex `(x, y)` takes the normal at full-grid
    `(x * stride, y * stride)`. Normals are taken before `transAdjust` moves edge heights; a
    transition edge keeps its coarse normal (my call: seams at transition edges stay retail).

- [ ] **Step 1: Write the failing tests.**
  - (a) Golden: the normals from `buildLandblockLod` WITHOUT opts, for a fixed synthetic
    `LandblockData` at side 4, 2 and 1, equal arrays computed from origin/main's code before the
    change. Run origin/main once to capture them and paste them as constants. This is the
    no-behaviour-change pin.
  - (b) With `fullResNormals` at side 2, vertex `(1, 1)`'s normal equals `fullResGridNormals(lb)`
    at index `4 * 9 + 4`.
  - (c) At side 8, with or without the option, the normals are identical.
  - (d) Every normal is unit length within 1e-6.
- [ ] **Step 2: Run and see (b) fail** (the golden passes before the change).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all four and see them pass.** Then mutation-prove the golden: swap one split
  direction and watch (a) fail; revert.
- [ ] **Step 5: Commit.** Message: `terrain: optional full-res normals for reduced blocks (default off)`.

### Task 9: `farShading` flag and installer

**Files:**
- Modify: `contract.ts` and `GfxSettings.ts` (add `farShading` to `LOW`)
- Modify: `packages/renderer/src/terrain/TerrainRenderer.ts`
- Modify: `env.ts`
- Modify: `main.ts`
- Create: `packages/renderer/src/dreamweave/gfx/farshading/index.ts`
- Modify: `install.ts`
- Test: `tests/verify-dreamweave-gfx-farshading.ts`
- Test: `tests/verify-dreamweave-gfx-settings.ts`

**Interfaces:**
- Produces:
  - `TerrainRenderer.setFullResFarNormals(on: boolean): void`. It stores the flag, passes it to
    every `buildLandblockLod` call and rebuilds only the loaded blocks whose side is under 8, through
    the existing rebuild path for LOD changes. Its getter is `fullResFarNormals`.
  - `GfxWorldEnv.terrainHost(): { setFullResFarNormals(on: boolean): void } | null`, defaulting to
    `null`.
  - `installFarShading(rt)`, which follows `effects.farShading`.

- [ ] **Step 1: Write the failing tests.**
  - The settings flag on Low and off on Classic.
  - A fake terrain host that records calls: Low gives `setFullResFarNormals(true)` and NO_EFFECTS
    gives `(false)`.
  - On a TerrainRenderer test double, toggling rebuilds reduced blocks only (count rebuilds).
    Follow the existing TerrainRenderer tests' fixture.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see them pass,** plus the typecheck.
- [ ] **Step 5: Commit.** Message: `gfx farShading: far terrain lit from full-res slopes (Low and up)`.

### Task 10: gfx-ab rows, GPU check, PR

- [ ] **Step 1: Add the gfx-ab rows.** Add `fx:farShading` against `fx:none` on `far-hill` (differs)
  to table `far`. Rerun the selftest and see it pass.
- [ ] **Step 2: Run gfx-ab `--expect far` and measure-perf** as in Task 7, Steps 3 and 4. Expected:
  PASS, and a GPU delta within noise. The work is CPU-only, so also report the block build time
  delta from the perf JSON.
- [ ] **Step 3: Export before and after captures** to `/mnt/c/Users/<windows-user>/Documents/dw-far-shading-review/review.md`.
  Then open a draft PR, with the body as in Task 7.

## PR 3: horizon (F)

### Task 11: ring geometry (pure)

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/horizon/ringGeometry.ts`
- Test: `tests/verify-dreamweave-gfx-horizon.ts`

**Interfaces:**
- Produces:
  - `RING_SAMPLE_CELLS = 2`
  - `RING_SINK_M = 2.5`
  - `buildRingSector(i: { centerBlock: { x: number; y: number }; innerRadiusBlocks: number; outerRadiusM: number; sector: { x0: number; y0: number; x1: number; y1: number }; heightsAt: (bx: number, by: number) => { heights: Uint8Array; landHeightTable?: Float32Array; terrain: Uint16Array } | null; colorOf: (terrainType: number) => [number, number, number] }): { positions: Float32Array; normals: Float32Array; colors: Float32Array; indices: Uint32Array }`
- **Geometry:** one vertex every 2 cells (5x5 per block). Blocks with Chebyshev distance
  `<= innerRadiusBlocks` from the centre are skipped (the hole). Blocks whose nearest point is
  beyond `outerRadiusM` are skipped. Heights are lowered by `RING_SINK_M`. Normals are computed from
  the ring's own samples. A null `heightsAt` (the world edge) skips the block.

- [ ] **Step 1: Write the failing tests.**
  - (a) No vertex lies inside the inner square.
  - (b) A sector entirely past `outerRadiusM` is empty.
  - (c) Every vertex y equals the sampled height minus 2.5.
  - (d) `heightsAt` returning null for x >= 254 leaves no vertex past the world edge and throws
    nothing.
  - (e) The normals are unit length.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see them pass.**
- [ ] **Step 5: Commit.** Message: `gfx horizon: ring sector geometry`.

### Task 12: horizon flag, data source, time-sliced ring, installer

**Files:**
- Modify: `contract.ts` and `GfxSettings.ts` (add `horizon` to `MEDIUM`)
- Modify: `packages/renderer/src/terrain/TerrainManager.ts`
- Modify: `env.ts`
- Modify: `main.ts`
- Create: `packages/renderer/src/dreamweave/gfx/horizon/index.ts`
- Modify: `install.ts`
- Test: `tests/verify-dreamweave-gfx-horizon.ts`
- Test: `tests/verify-dreamweave-gfx-settings.ts`

**Interfaces:**
- Consumes: Task 11's `buildRingSector`; Task 2's `farState`, `HAZE_FOG_TARGET_M` and `MARGIN_M`.
- Produces:
  - `TerrainManager.readBlockData(fileId: number): CellLandblockData | null`. It is read-only, does
    not load or cache the block, and copies the spike's version (branch `spike/far-terrain`, commit
    1b94cb1).
  - `TerrainManager.getLandHeightTable(): Float32Array | undefined`.
  - `GfxWorldEnv.landHeights(): { read(bx: number, by: number): ...; colorOf(t: number): [number, number, number] } | null`.
    `colorOf` is the mean colour of the terrain type's base texture (the spike's
    `averageTextureColor`), cached.
  - `installHorizon(rt)`.
- **Ring placement:** `ringOuterM = HAZE_FOG_TARGET_M[active] + 2 * MARGIN_M`, and the installer
  writes `farState.ringOuterM` (null when off).
- **Sectors:** the ring is split into sectors of 8x8 blocks. On a landblock change, sectors are
  rebuilt within a frame budget of 2 ms per frame, oldest first. The old mesh stays drawn until a
  sector's new one is ready, and no frame rebuilds the whole ring.
- **Visibility:** hidden while `mapView()` or `sealedInterior()`.
- **Material:** a vertex-colour material, lit and fogged like terrain. A debug switch,
  `horizonProbe`, makes it flat magenta.
- **A shed below Medium:** `farState.ringOuterM` becomes null at once, so haze's fog end eases in.
  The ring hides when that ease reports done (Task 5's debug info `fogEnd` is at or under the grid
  edge).

- [ ] **Step 1: Write the failing tests.**
  - The settings: `horizon` is on for Medium and High and off for Low and Classic.
  - The installer with fakes:
    - Medium sets `farState.ringOuterM === 4884`.
    - `NO_EFFECTS` sets it to null and removes the mesh.
    - A landblock change spends at most the frame budget per frame. Use a fake clock with
      `buildRingSector` costed at 1 ms per sector, and assert at most 2 sectors per frame.
    - `mapView` true hides the mesh.
    - A shed from Medium to Low hides the mesh only after the fog-end ease completes.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see them pass,** plus the haze tests and the typecheck.
- [ ] **Step 5: Commit.** Message: `gfx horizon: low-poly ring past the grid edge (Medium and up)`.

### Task 13: gfx-ab rows, GPU check, seam check, PR

- [ ] **Step 1: Add the gfx-ab rows.** Add variant `fx:horizon-probe` and these rows to table `far`:
  - `fx:horizon` vs `fx:horizon-probe` differs on `far-hill` (the ring draws).
  - `medium` vs `low` differs on `far-hill`.

  Rerun the selftest and see it pass.
- [ ] **Step 2: Run gfx-ab `--expect far` and measure-perf** as in Task 7. Expected: PASS, and
  within +0.5 ms GPU at 8 and +1 ms at 15. Also report the per-frame rebuild time while walking
  across 3 landblock edges.
- [ ] **Step 3: Check the seam.** Inspect the ring's inner edge in a `far-hill` capture at draw
  distance 8 and Medium. The spike's `v1-hill-farbake+horizon-dd8.png` showed a pale sliver there;
  say whether it is a seam or water, and fix a seam (deeper sink, or a skirt).
- [ ] **Step 4: Export captures** to `/mnt/c/Users/<windows-user>/Documents/dw-far-horizon-review/review.md`
  and open a draft PR.

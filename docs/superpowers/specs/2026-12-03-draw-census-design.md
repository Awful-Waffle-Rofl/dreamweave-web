# Node draw census - design (architect, 2026-12-03), orchestrator decisions applied

## Orchestrator decisions
- v1 MIRRORS the main.ts world wiring in the tool (no upstream extraction; dw-web hard rule: keep upstream diffs minimal). Every mirrored block cites its main.ts line.
- Per-preset rows use each tier's own draw distance (TIER_ROWS) PLUS one fixed LDD-8 row (classic) for the stable ratchet.
- Calibration tolerance: total within 5% per heading; buckets of >= 20 draws within 10% or 5 draws. Particles/nametags/markers excluded by name.
- Calibration constant (perf-ratchet-lib.ts:209, 8.5 us/draw) predates instancing: label estimated ms "uncalibrated" until recalibrated.

## Current state (architect findings)
- tests/_harness/stubGl.ts lets a real THREE.WebGLRenderer render in Node and records draws (:1-14, :171-177); already used by tools/bench-indoor-view.ts:24.
- Textures are DataTextures (TextureManager.ts:252); MaterialFactory/TextureManager construct in Node (tests/_harness/a9b4-world.ts:98-100). No DOM in ModelRenderer, SetupModelRenderer, MaterialFactory, DegradeLod, SceneryInstancer/Pool, EnvCellRenderer, TerrainRenderer, BaseTerrainPool, OverlayMergePool.
- SceneManager builds scene/camera without WebGL and installs the hidden-subtree skip (SceneManager.ts:133-136); renderer is public (:38); render() runs frameHook then indoor two-pass or plain render (:373-386); initRenderer touches window (:172-179) - assign a stub renderer instead.
- Buckets: CENSUS_CATEGORY_SRC (tools/lib/scene-census.ts:47-51), DRAW_CENSUS_SRC wraps renderBufferDirect (:82-117); eval in Node via new Function (tests/verify-perf-scene-census.ts:9-11).
- three 0.186.1; double-sided transparent = 2 renderBufferDirect calls (WebGLRenderer.js:2165-2179).
- World wiring inline in main.ts:2440-2705; per-frame: terrain update/pump (:22289, :22307), surface-cell visibility (:2932-2968; helpers applySurfaceCellVisibility world/buildingCells.ts:341, cameraGateView scene/IndoorView.ts:183), indoor view (:2969-3025), LOD (:22471-22477).
- deg_mul pin: harnessDegMulPin / ?degmul= (utils/debugTools.ts:38-47), applied main.ts:2384-2387.
- Tiers change LDD (5/8/11/15) + degrade prefs (dreamweave/gfx/qualityTiers.ts:19-24); effects per preset GfxSettings.ts:20-30; installEnhancedGraphics takes a plain host (gfx/install.ts:131), already run on the stub renderer (tests/verify-dreamweave-gfx-water-patch.ts:450, :543-552); createGfxWorldEnv exported (gfx/env.ts:205). Extra passes: water mirror (gfx/water/mirror.ts:672), shadow map (gfx/shadows/pass.ts:345), post quads (GfxPipeline.ts:393, :416), haze probe (gfx/haze/probe.ts:5).
- ServerObject.createData stored (world/ServerObjectManager.ts:377, :1350); constructor needs (setupModelRenderer, appearanceManager, scene) (:1007-1011).
- measure-perf viewport 1568x775 (tools/measure-perf.ts:130), PARK {x:32532, north:34567} (:206), draw census only at idle yaw 0 (:774-779). headingBin perf-ratchet-lib.ts:123.
- landblock-content-census A9B4 r8: 4.5 s wall, 2.3 GB peak RSS.
- verification/perf/ is TRACKED. tests/fixtures/ac-session-*.bin is auto-loaded by tests/verify-session-replay-corpus.ts:44-46 - never use that name.

## Approach A (chosen): real SceneManager + shipped builders + real WebGLRenderer on stubGl, counted with DRAW_CENSUS_SRC itself (three does culling, groups, instancing, two-pass, mirror culling). Rejected B: reimplementing frustum/draw model.

## Server objects (~40% of town draws): a live tool dumps each object's createData + position/parent into a committed .json.gz fixture; Node replays via ServerObjectManager.createObject. --no-server-objects flag remains.

## Plan
1. Spike: tools/lib/draw-census/world.ts builds A9B4 r8 with real builders, stub renderer, installMirrorAwareCulling; render once. Confirm ModelRenderer.createMesh, SceneManager.render, SkyboxRenderer, ServerObjectManager.createObject run in Node. Report wall time + RSS.
2. World assembler mirroring main.ts:2440-2705 (pools named sceneryinst/staticinst/bldginst, freezeStaticTransform, instancer on EnvCellRenderer, setupModelRenderer.setDegradeLod, degradeLod.setPrefs from tier row + pinned deg_mul) and frame.ts mirroring the per-frame steps. Verify: block/model/cell counts equal landblock-content-census on the same spot.
3. Pure lib tools/lib/draw-census-lib.ts: camera pose per heading (RetailCamera constants or recorded matrix), matrixWalkVisits(scene) with the skip's semantics, pass attribution (wrap renderer.render, read info.render.calls per call keyed by root), estimateRealGpu reused, result schema, ratchet compare. Census: one warm-up + one measured frame. Test tests/verify-draw-census-lib.ts (no DATs, CI, ~1 s): InstancedMesh=1, 3 groups=3, double-sided transparent=2, out of frustum=0; matrixWalkVisits == spied updateMatrix calls under the real installHiddenSubtreeMatrixSkip; ratchet verdicts.
4. Presets in order classic, low, medium, high: apply TIER_ROWS, GfxSettings storage:null + setPreset(p,{persist:false}), installEnhancedGraphics with createGfxWorldEnv, time of day fixed at noon. Verify classic = 1 pass, high shows shadow + mirror passes (lib test on synthetic scene + PR output).
5. Live calibration tool tools/draw-census-live.ts on tools/lib/game-session.ts: park at PARK, 12 yaws, settle, DRAW_CENSUS_SRC 30 frames, record camera matrixWorld + projection; writes verification/perf/draw-census/live-<label>.json + the object fixture. Uses ?degmul=1&diag=1.
6. draw-census --calibrate <live.json>: recorded poses + objects, per-bucket diff, tolerance above.
7. CLI: npx tsx tools/draw-census.ts [0xXXYY] [--headings 12] [--preset all|classic|low|medium|high] [--ldd N] [--no-server-objects] [--check|--update-baseline] [--label L]. Run output verification/perf/draw-census/<label>.json (gitignore that folder). Baseline tests/fixtures/draw-census/baseline-a9b4.json; objects tests/fixtures/draw-census/a9b4-objects.json.gz. --check exact compare, exit 3 on any rise with diff; a fall prints "improved, run --update-baseline". JSON records notModeled[], calibration sha + age in commits (warn past 50). Verify: --check twice identical; mutate one pool name -> --check fails.

## Not seen by the census (route to live runs)
GC/allocation; game-code JS (anim, physics, network, UI/DOM, picking raycasts 5.5%); GPU shader/fill/overdraw/triangles; texture upload + program link stalls; particles/nametags/markers; moving/spawning objects; dynamic resolution/adaptive degrade (pinned); time of day/weather.

## Risks
- Mirrored wiring drifts silently (hygiene test forbids source-text pins) - mitigated by recalibration + age warning.
- [?] ServerObjectManager.createObject and SceneManager resize run without window - spike confirms.
- [?] createData survives JSON (typed arrays) and is reachable from the page via acDebug - confirm before step 5.
- [?] gfx effects may draw nothing under a stub env (water needs terrain blocks + reflectables) - would under-count high's passes.

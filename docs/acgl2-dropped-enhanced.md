# DreamWeave Enhanced features dropped under acgl2

Owner ruling: while acgl2 (`packages/acgl2`) draws the world frame, the features below are dropped. They stay in the three.js path, so they can be seen today and reinstated later one at a time. Kept under acgl2 (not covered here): shadows, sun aim, the sky layers, the horizon ring, and haze fog reach (how far out the fog ends).

All code locations are `path:line` at the head of this branch, under `packages/renderer/src/dreamweave/gfx/`, written relative to that folder.

## How to see any of them today

- Open the game WITHOUT acgl2. acgl2 is off unless the URL asks for it (`?acgl2=1`, `acgl2Requested`, `../acgl2/switch.ts:4`), so a page with no `acgl2` parameter or with `?acgl2=0` is the three.js renderer.
- Pick the tier with the four buttons at the top of Options > Graphics Options (`tierButtons.ts`): Classic, Low, Medium, High. The tier-to-effect map is `GfxSettings.ts:19-21`. Classic has none of these effects.
- To flip one effect on its own, use the debug handle: `__ac.gfx.setEffects({ bloom: true }, { persist: false })` (`contract.ts:93-106`, `GfxSettings.ts` `setEffects`). Effect keys are the names in the table below. `persist: false` keeps it out of saved settings.
- To compare, load the same spot twice: once with `?acgl2=1` (acgl2, none of these) and once with `?acgl2=0` at the tier named in the table.

## Summary

| Feature | Effect key | Low | Medium | High | Section |
|---|---|---|---|---|---|
| Bloom | `bloom` | no | yes | yes | 1 |
| Ambient occlusion (AO) | `ao` | no | yes | yes | 2 |
| Colour grade | `grade` | yes | yes | yes | 3 |
| Hemisphere ambient tint | `hemi` | yes | yes | yes | 4 |
| HDR light ceiling | (runs with `grade`) | yes | yes | yes | 5 |
| Lamp and torch lights | `lights` | no | yes | yes | 6 |
| Elemental weapon lights | `lights` | no | yes | yes | 7 |
| Per-pixel lighting | `smoothing` | no | no | yes | 8 |
| Foliage alpha-to-coverage | `foliage` | yes | yes | yes | 9 |
| Far shading | `farShading` | yes | yes | yes | 10 |
| Water: flow and sky tint | `water` | yes | yes | yes | 11 |
| Water: sky reflection, ripples, glints, foam | `waterdetail` | no | yes | yes | 12 |
| Water: planar mirror (High) | `watermirror` | no | no | yes | 13 |
| Haze colour tint and sky probe | `haze` (colour half) | yes | yes | yes | 14 |

Cost: no per-effect GPU or CPU number is recorded in this repo. `docs/performance-budgets.md:686-720` documents the tool that would measure them (`tools/gfx-ab.ts`, per-preset GPU and CPU ms) but holds no results for these effects. Every section below therefore says "not measured" unless a design budget exists, and a design budget is a cap the plan set, not a measurement.

Reinstating, in general: acgl2 has no post-process target of its own. The host owns the scene target and the canvas, and acgl2 draws into whatever target it is handed (`packages/acgl2/README.md`, "Host contract"). So a post effect (bloom, AO, grade) would run as a pass on the host's target after `drawAlpha`, or as a new acgl2 pass that reads the colour and depth the host binds. A shader step goes into acgl2's own programs (`packages/acgl2/src/shaders/`: `land.ts`, `mesh.ts`, `cell.ts`, shared light code in `common.ts`).

## 1. Bloom

- **Looks like:** a soft glow around very bright things outdoors (flames, spell effects, sun glints), added over the finished picture. Flame cores themselves stay as retail draws them; only the halo is new. Off inside sealed interiors.
- **Presets:** Medium, High (`GfxSettings.ts:20`).
- **Code:** `post/bloom.ts:178` (`createBloomPass`; strength, threshold and level weights at `:47-70`), registered at `post/index.ts:14-15`.
- **Cost:** not measured.
- **To reinstate:** a post pass. It needs the finished HDR scene colour, so it hooks after `drawAlpha` on the host's target (the same place the three.js pass runs today), not inside an acgl2 program. It also depends on the HDR light ceiling (section 5) for its input cap.
- **See it today:** `?acgl2=0`, Medium or High; or `setEffects({ bloom: true })` at any non-Classic tier. Best seen outdoors at night near a fire.

## 2. Ambient occlusion

- **Looks like:** soft darkening in creases and where objects meet the ground or walls, which gives the scene more depth. Fades out beyond about 70 m.
- **Presets:** Medium, High (`GfxSettings.ts:20`).
- **Code:** `post/ao.ts:138` (`createAoPass`; strength, radius and max distance at `:18-21`), registered at `post/index.ts:13`.
- **Cost:** not measured. The pass renders at half resolution (`post/ao.ts:43`, `aoHalfSize`).
- **To reinstate:** a post pass that reads the scene depth texture and multiplies the colour. acgl2 would need to draw into a target whose depth is readable (the host's scene target already has a depth texture for the three.js pass), so it hooks after `drawOpaque` or after `drawAlpha` on that target.
- **See it today:** `?acgl2=0`, Medium or High, outdoors in a town with buildings.

## 3. Colour grade

- **Looks like:** a film-style finish: highlights roll off smoothly instead of clipping, slightly richer colour, a gentle contrast curve, warm highlights and cool shadows, and a mild darkening toward the screen corners.
- **Presets:** Low, Medium, High (`GfxSettings.ts:19-21`).
- **Code:** `look/grade.ts:42` (`createGradeStage`; exposure and saturation at `:14-15`), registered at `look/index.ts:18` as a composite stage.
- **Cost:** not measured. It makes the scene target HalfFloat while on (`look/grade.ts` header).
- **To reinstate:** a post pass (fullscreen) on the host target, last in the chain. The host's composite already does the light-source restore after the stages, so the grade has to sit before that step.
- **See it today:** `?acgl2=0`, Low or higher. Compare against Classic for the plainest before/after.

## 4. Hemisphere ambient tint

- **Looks like:** surfaces facing up pick up a cool blue-ish ambient and surfaces facing down a warm brown one, instead of retail's single flat ambient colour. Off underground.
- **Presets:** Low, Medium, High (`GfxSettings.ts:19`, effect `hemi`).
- **Code:** `look/hemi.ts:30` (`createHemiStep`; sky and ground colours at `:16-17`), registered at `look/index.ts:17`.
- **Cost:** not measured. Per-vertex only.
- **To reinstate:** a shader step in acgl2's vertex light sum (`packages/acgl2/src/shaders/common.ts:182`, `vertexLight`, used by land, mesh and cell). It needs the world-up component of the normal and a per-frame on/off uniform. It is not a post pass. Note it changes the retail light sum, which `docs/acgl2-light-parity.md` measures against.
- **See it today:** `?acgl2=0`, Low or higher, outdoors. About 1.7-1.8 points of whole-frame luminance at Low and High come from the Enhanced steps together (`docs/acgl2-light-parity.md:76-80`, a derived figure, not split per step).

## 5. HDR light ceiling

- **Looks like:** by itself, nothing: it lets lit surfaces go brighter than 1.0 so the grade's highlight roll-off can keep the hue of sunlit stone instead of clipping per channel. It exists to feed the grade and bloom.
- **Presets:** runs while `grade` is on and the viewer is outdoors, so Low, Medium, High.
- **Code:** `look/hdr.ts:25` (`createHdrStep`), registered at `look/index.ts:18`.
- **Cost:** not measured; the scene target is HalfFloat while it runs.
- **To reinstate:** only together with the grade or bloom. A uniform ceiling in acgl2's light clamp plus a HalfFloat host target.
- **See it today:** no separate toggle in the UI. It follows `grade`; `setEffects({ grade: false })` removes it.

## 6. Lamp and torch lights (outdoor static lights)

- **Looks like:** lamps, torches and other lights placed in the world cast a warm pool of light on the ground and walls outdoors. Retail never lit the outdoors with these. The nearest few are used (the cap is `DW_L_MAX` = 8, `lights/lightSet.ts:25`).
- **Presets:** Medium, High (`GfxSettings.ts:20`, effect `lights`).
- **Code:** `lights/index.ts:93` (installer), `lights/staticLights.ts:108` (`StaticLightIndex`; intensity cap 1.5 and range scale 1.4 at `:51-53`), `lights/lightSet.ts` (nearest-N pick and upload).
- **Cost:** not measured.
- **To reinstate:** a shader step, plus a light feed. acgl2 already has a light table and per-object light sets (`packages/acgl2/src/gl/Lights.ts`, `MAX_LIGHTS` 256, and `world/ObjectLights.ts`, `world/CellLights.ts`) built for retail's own lights. The outdoor lamps would be extra entries in that table, picked per frame by distance, and the land and mesh programs would have to apply them outdoors (they apply light sets only to cell and object parts today). The static light index in the host is already kept at load time whatever the preset, so the data side exists.
- **See it today:** `?acgl2=0`, Medium or High, at night near a lamp post or torch.

## 7. Elemental weapon lights

- **Looks like:** a wielded weapon with a fire, lightning, frost or acid glow lights up its surroundings in that colour, and a launched missile keeps its glow in flight.
- **Presets:** Medium, High (`GfxSettings.ts:20`, effect `lights`).
- **Code:** `lights/weaponLights.ts:29-40` (element flags, intensity 1.8, range 8, scan every 15 frames); switch `install.ts:219` (`weaponLights`).
- **Cost:** not measured. Discovery runs every 15 frames (`weaponLights.ts:40`), positions are read every frame.
- **To reinstate:** same route as section 6: extra entries in acgl2's light table, fed from the host's wielded-item scan (the scan stays host-side; it reads server objects, which acgl2 does not own).
- **See it today:** `?acgl2=0`, Medium or High, with an elemental weapon wielded (your own or another player's).

## 8. Per-pixel lighting (`smooth`)

- **Looks like:** the sun's light on terrain and objects, and dungeon torch pools, are worked out per pixel instead of per vertex, so lighting edges look smoother and torch pools are round instead of faceted.
- **Presets:** High only (`GfxSettings.ts:21`, effect `smoothing`).
- **Code:** `smooth/index.ts:267` (`createSmoothStep`; pool constants at `:75-114`; kinds at `:66`).
- **Cost:** not measured.
- **To reinstate:** a shader step that moves part of acgl2's `vertexLight` (`shaders/common.ts:182`) into the fragment stage for land, mesh and cell programs, with the normal passed as a varying. This is the largest change of the group: it alters retail's per-vertex lighting model that acgl2 reproduces on purpose, so it would need to be switchable per frame.
- **See it today:** `?acgl2=0`, High; or `setEffects({ smoothing: true })` at Medium to isolate it.

## 9. Foliage alpha-to-coverage

- **Looks like:** the edges of tree and bush leaves, fences and grilles are antialiased instead of jagged and shimmering.
- **Presets:** Low, Medium, High (`GfxSettings.ts:19`, effect `foliage`).
- **Code:** `foliage/index.ts:31` (installer), `foliage/a2c.ts:114` (`applyCutoutA2c`) and `:154` (`syncCutoutA2c`), plus `foliage/ramp.ts` and `foliage/mipCoverage.ts`.
- **Cost:** not measured. The header (`foliage/index.ts`) records one extra compiled program variant per clip-surface program.
- **To reinstate:** a pipeline state change plus a shader tweak on acgl2's clip pass (`PIPE_MESH_CLIP`, `packages/acgl2/src/draw/Pipelines.ts:18`; the discard is at `shaders/mesh.ts:70`): enable alpha-to-coverage and a sharpened alpha, and change the blend as `a2c.ts` does. It only does anything when the target is multisampled (`a2c.ts:91`, `drawTargetMultisampled`). Not a post pass.
- **See it today:** `?acgl2=0`, Low or higher, looking at tree canopies from a distance; or `setEffects({ foliage: false })` to see the difference.

## 10. Far shading

- **Looks like:** distant hills keep their slopes and shading instead of flattening, because far (reduced detail) terrain blocks are lit from the full-resolution normals.
- **Presets:** Low, Medium, High (`GfxSettings.ts:19`, effect `farShading`).
- **Code:** `farshading/index.ts:17` (installer; it only tells the terrain host to build the reduced blocks with full-resolution normals).
- **Cost:** not measured.
- **To reinstate:** a mesh-build option in acgl2's terrain LOD build (`packages/acgl2/src/world/Terrain.ts`): compute the vertex normals of a reduced block from the full-resolution grid. No shader or pass change.
- **See it today:** `?acgl2=0`, Low or higher, looking at far hills at a low sun angle.

## 11. Water: flow and sky tint (level 1)

- **Looks like:** water textures drift and flow in the direction the water runs, and carry a subtle sky tint that depends on the viewing angle.
- **Presets:** Low, Medium, High (`GfxSettings.ts:19`, effect `water`).
- **Code:** installer `water/index.ts:85` and `:228`; level rule `water/contract.ts:21` (`waterLevel`); shader patch `water/patch.ts`, `water/materials.ts`; the per-vertex field the flow is read from `water/field.ts:55` (`WaterField`) and `water/fieldTexture.ts:81`.
- **Cost:** design notes in `docs/superpowers/plans/2026-12-02-enhanced-water.md:205-210`: the field drains at most 1 ms per frame while loading and is 0 at steady state; levels 1 and 2 add per-water-pixel samples. No measurement.
- **To reinstate:** a shader step in acgl2's land program (`packages/acgl2/src/shaders/land.ts`) for the water terrain types 0x10-0x14, plus a small data texture built on the CPU from the loaded blocks (the water field). Terrain geometry does not change.
- **See it today:** `?acgl2=0`, Low or higher, at a river or lake.

## 12. Water: sky reflection, ripples, sun and moon glint, shore foam (level 2)

- **Looks like:** water reflects the real sky (clouds, sun, moon, stars) with a Fresnel falloff, shows ripples, sun and moon sparkle, white foam along the bank, and a depth tint that darkens away from the shore.
- **Presets:** Medium, High (`GfxSettings.ts:20`, effect `waterdetail`).
- **Code:** sky capture `water/skyCapture.ts:194` (`WaterSkyCapture`, a 128 px cube refreshed about every 0.5 s, `:54-56`), created at `water/index.ts:126`; moon glint `water/moonGlint.ts:52`; foam, ripples and depth tint in `water/patch.ts`.
- **Cost:** not measured. The sky cube is six small renders every 0.5 s (constants at `water/skyCapture.ts:54-56`).
- **To reinstate:** a shader step in the land program for water, plus a separate render for the sky cube. acgl2 already draws the sky itself (`packages/acgl2/src/sky/SkyPass.ts`), so the cube could be six small renders of that pass into a cube target. The foam, ripple and depth-tint parts need the water field from section 11.
- **See it today:** `?acgl2=0`, Medium or High, at a lake at noon and again at night for the moon glint.

## 13. Water: planar mirror (High)

- **Looks like:** at High, still water also mirrors nearby terrain and buildings, drawn from a reflected camera. Water at other heights falls back to the sky reflection of section 12.
- **Presets:** High only (`GfxSettings.ts:21`, effect `watermirror`).
- **Code:** `water/mirror.ts:247` (`WaterMirror`), created at `water/index.ts:145`; visibility and height choice in `water/mirrorVisibility.ts`, `water/mirrorMath.ts`.
- **Cost:** the design set a cap of +0.5 ms CPU at river-noon, with three levers if over: quarter resolution, render every second frame, terrain only (`docs/superpowers/plans/2026-12-02-enhanced-water.md:327-331`). That is a budget, not a measurement; the quarter-resolution and every-second-frame levers are in code (`water/mirror.ts:54-59`).
- **To reinstate:** a separate render. It draws terrain and building pools from a reflected camera into its own target, then the water shader samples it. In acgl2 this would be a second `drawOpaque`-style pass with a mirrored view (acgl2 already supports a second viewport, `packages/acgl2/README.md` "Second viewport and the portal tunnel (A4.8)"), plus the shader step from section 12. It is the most expensive item to bring back.
- **See it today:** `?acgl2=0`, High, beside a calm lake or river with buildings or hills on the far bank.

## 14. Haze colour tint and its sky probe

- **Looks like:** distant terrain fades toward the colour of the sky just above the horizon (warm at dusk, blue by day) instead of a flat grey fog colour. The tint is capped so it never brightens the fog colour by more than 15 percent. Haze reach (how far out the fog ends) is NOT dropped; only this colour half is.
- **Presets:** Low, Medium, High (`GfxSettings.ts:19`, effect `haze`).
- **Code:** shader step `haze/shader.ts:113` (`createHazeStep`; strength `HAZE_K` 0.6 at `:41`, luminance cap at `:51`); sky probe `haze/probe.ts:37` (`HazeProbe`, 16 px cube, refreshed about every 1 s, `:29-31`); wired in `haze/index.ts` (frame hook at `:244`, installer at `:270`). Reach lives in `haze/fogReach.ts` and is kept.
- **Cost:** not measured. The probe is six 16 px face renders about once a second.
- **To reinstate:** a shader step in acgl2's fog mix (the fog colour is mixed per fragment in the land, mesh and cell programs from `Frame.fogParams`, see `packages/acgl2/README.md` "Colour and fog"), plus a small probe: a 16 px cube of acgl2's own sky pass, sampled along the view ray at the horizon band. A cheaper variant would take one horizon colour from the sky gradient instead of a cube, which is a different look, not the same effect.
- **See it today:** `?acgl2=0`, Low or higher, looking at far hills at dawn or dusk. `setEffects({ haze: false })` removes both the reach and the tint, so for the tint alone compare against `?acgl2=1`, where reach is kept but the tint is not.

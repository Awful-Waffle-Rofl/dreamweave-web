# DreamWeave Enhanced features dropped under acgl2

Owner ruling: while acgl2 (`packages/acgl2`) draws the world frame, the features below are dropped. Their three.js code is deleted from the tree (cutover task C12) and survives only in git history, at the pre-deletion commit `95ea11c5aaa5347dfd92591319c4242ea5742896` of the `acgl2` branch. Kept under acgl2 (not covered here): shadows, sun aim, the sky layers, the horizon ring, and haze fog reach (how far out the fog ends). The Graphics panel is unchanged: the tier presets (`GfxSettings.ts:21-23`) still list these effect keys, and nothing consumes them.

Every "Code:" line below is a permalink at that commit, under `packages/renderer/src/dreamweave/gfx/`, so the original code and its line numbers can be read exactly as they were. Lines written `GfxSettings.ts:N` (presets) are the same at the current head and at that commit.

Deleted in C7 (with the three shadow pass): the foliage alpha-to-coverage files (`foliage/`), which nothing imported any more. Also left behind, dead: `terrainMaterialHooks.created` (the water recorder is gone, the hook stays null), and the gfx-ab expectation tables for these effects (`tools/lib/gfx-ab-expect/`).

## Summary

| Feature | Effect key | Low | Medium | High | Section |
|---|---|---|---|---|---|
| Bloom | `bloom` | no | yes | yes | 1 |
| Ambient occlusion (AO) | `ao` | no | yes | yes | 2 |
| Colour grade | `grade` | yes | yes | yes | 3 |
| Hemisphere ambient tint | `hemi` | yes | yes | yes | 4 |
| HDR light ceiling | (runs with `grade`) | yes | yes | yes | 5 |
| Lamp and torch lights (REINSTATED for landblock statics, see section 6) | `lights` | no | yes | yes | 6 |
| Elemental weapon lights (REINSTATED, weapon glow only, see section 7) | `lights` | no | yes | yes | 7 |
| Per-pixel lighting | `smoothing` | no | no | yes | 8 |
| Foliage alpha-to-coverage (REINSTATED, see section 9) | `foliage` | yes | yes | yes | 9 |
| Far shading | `farShading` | yes | yes | yes | 10 |
| Water: flow and sky tint | `water` | yes | yes | yes | 11 |
| Water: sky reflection, ripples, glints, foam | `waterdetail` | no | yes | yes | 12 |
| Water: planar mirror (High) | `watermirror` | no | no | yes | 13 |
| Haze colour tint and sky probe | `haze` (colour half) | yes | yes | yes | 14 |

Cost: no per-effect GPU or CPU number is recorded in this repo. `docs/performance-budgets.md:686-720` documents the tool that would measure them (`tools/gfx-ab.ts`, per-preset GPU and CPU ms) but holds no results for these effects. Every section below therefore says "not measured" unless a design budget exists, and a design budget is a cap the plan set, not a measurement.

Reinstating, in general: **the post chain infrastructure is REINSTATED (F1).** acgl2 now owns an offscreen scene target and a stage registry (`packages/acgl2/src/post/`, `acgl2.post`; `packages/acgl2/README.md`, "Post chain (F1)"). While at least one stage is enabled the host frame draws the world into that target (multisampled with the canvas's sample count, RGBA8 or RGBA16F for an HDR stage, depth and stencil), resolves it, runs the stages in order and composites onto the canvas before the world markers and the overlay hook, which are never post-processed. With no stage enabled the frame is the canvas frame it always was. A post effect (bloom, AO, grade) is now a `PostStage` registered on `acgl2.post`; **no effect is wired yet**, the chain carries only its built-in identity stage (tests, the smoke, the cost measurement). What is NOT reinstated by F1: any look. The sections below still say what each effect needs; read "a pass on the host's target" as "a stage on `acgl2.post`". A shader step goes into acgl2's own programs (`packages/acgl2/src/shaders/`: `land.ts`, `mesh.ts`, `cell.ts`, shared light code in `common.ts`).

## 1. Bloom

- **Looks like:** a soft glow around very bright things outdoors (flames, spell effects, sun glints), added over the finished picture. Flame cores themselves stay as retail draws them; only the halo is new. Off inside sealed interiors.
- **Presets:** Medium, High (`GfxSettings.ts:22`).
- **Code:** [`post/bloom.ts:178`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/post/bloom.ts#L178) (`createBloomPass`; strength, threshold and level weights at [`:47-70`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/post/bloom.ts#L47-L70)), registered at [`post/index.ts:12-13`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/post/index.ts#L12-L13).
- **Cost:** not measured.
- **To reinstate:** a post pass. It needs the finished HDR scene colour, so it hooks after `drawAlpha` on the host's target (where the deleted three.js pass ran), not inside an acgl2 program. It also depends on the HDR light ceiling (section 5) for its input cap.

## 2. Ambient occlusion

- **Looks like:** soft darkening in creases and where objects meet the ground or walls, which gives the scene more depth. Fades out beyond about 70 m.
- **Presets:** Medium, High (`GfxSettings.ts:22`).
- **Code:** [`post/ao.ts:138`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/post/ao.ts#L138) (`createAoPass`; strength, radius and max distance at [`:18-21`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/post/ao.ts#L18-L21)), registered at [`post/index.ts:11`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/post/index.ts#L11).
- **Cost:** not measured. The pass renders at half resolution (`post/ao.ts:43`, `aoHalfSize`).
- **To reinstate:** a post pass that reads the scene depth texture and multiplies the colour. acgl2 would need to draw into a target whose depth is readable (the deleted three.js path's scene target had one), so it hooks after `drawOpaque` or after `drawAlpha` on that target.

## 3. Colour grade

- **Looks like:** a film-style finish: highlights roll off smoothly instead of clipping, slightly richer colour, a gentle contrast curve, warm highlights and cool shadows, and a mild darkening toward the screen corners.
- **Presets:** Low, Medium, High (`GfxSettings.ts:21-23`).
- **Code:** [`look/grade.ts:42`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/look/grade.ts#L42) (`createGradeStage`; exposure and saturation at [`:14-15`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/look/grade.ts#L14-L15)), registered at [`look/index.ts:20`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/look/index.ts#L20) as a composite stage.
- **Cost:** not measured. It makes the scene target HalfFloat while on (`look/grade.ts` header).
- **To reinstate:** a post pass (fullscreen) on the host target, last in the chain. The host's composite already does the light-source restore after the stages, so the grade has to sit before that step.

## 4. Hemisphere ambient tint

- **Looks like:** surfaces facing up pick up a cool blue-ish ambient and surfaces facing down a warm brown one, instead of retail's single flat ambient colour. Off underground.
- **Presets:** Low, Medium, High (`GfxSettings.ts:21`, effect `hemi`).
- **Code:** [`look/hemi.ts:30`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/look/hemi.ts#L30) (`createHemiStep`; sky and ground colours at [`:16-17`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/look/hemi.ts#L16-L17)), registered at [`look/index.ts:17-18`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/look/index.ts#L17-L18).
- **Cost:** not measured. Per-vertex only.
- **To reinstate:** a shader step in acgl2's vertex light sum (`packages/acgl2/src/shaders/common.ts:182`, `vertexLight`, used by land, mesh and cell). It needs the world-up component of the normal and a per-frame on/off uniform. It is not a post pass. Note it changes the retail light sum, which `docs/acgl2-light-parity.md` measures against.

## 5. HDR light ceiling

- **Looks like:** by itself, nothing: it lets lit surfaces go brighter than 1.0 so the grade's highlight roll-off can keep the hue of sunlit stone instead of clipping per channel. It exists to feed the grade and bloom.
- **Presets:** runs while `grade` is on and the viewer is outdoors, so Low, Medium, High.
- **Code:** [`look/hdr.ts:25`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/look/hdr.ts#L25) (`createHdrStep`), registered at [`look/index.ts:19`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/look/index.ts#L19).
- **Cost:** not measured; the scene target is HalfFloat while it runs.
- **To reinstate:** only together with the grade or bloom. A uniform ceiling in acgl2's light clamp plus a HalfFloat host target.

## 6. Lamp and torch lights (outdoor static lights)

**Reinstated under acgl2 for landblock statics** (night torch-pool parity, branch `acgl2-torchpool`): the loader reports each landblock static's Setup lights to `Acgl2.glow` (`packages/acgl2/src/world/GlowLights.ts`), the frame picks the nearest 8 into the Lights block's own glow region (`gl/Lights.ts`), and the `land` and `mesh` programs add them per fragment (`glowLight`, `shaders/common.ts`). The host gate is `dreamweave/acgl2/glowHost.ts` (the `lights` effect, no sealed interior, the daylight gain). Not reinstated: the elemental weapon glow (section 7), and the glow on cell geometry and cell objects (an outdoor lamp never lit an interior). The text below is the original deleted feature.

- **Looks like:** lamps, torches and other lights placed in the world cast a warm pool of light on the ground and walls outdoors. Retail never lit the outdoors with these. The nearest few are used (the cap is `DW_L_MAX` = 8, `lights/lightSet.ts:25`).
- **Presets:** Medium, High (`GfxSettings.ts:22`, effect `lights`).
- **Code:** [`lights/index.ts:93`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/lights/index.ts#L93) (installer), [`lights/staticLights.ts:108`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/lights/staticLights.ts#L108) (`StaticLightIndex`; intensity cap 1.5 and range scale 1.4 at [`:51-53`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/lights/staticLights.ts#L51-L53)), [`lights/lightSet.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/lights/lightSet.ts) (nearest-N pick and upload).
- **Cost:** not measured.
- **To reinstate:** a shader step, plus a light feed. acgl2 already has a light table and per-object light sets (`packages/acgl2/src/gl/Lights.ts`, `MAX_LIGHTS` 256, and `world/ObjectLights.ts`, `world/CellLights.ts`) built for retail's own lights. The outdoor lamps would be extra entries in that table, picked per frame by distance, and the land and mesh programs would have to apply them outdoors (they apply light sets only to cell and object parts today). The host's static light index (`lights/staticLights.ts`) is deleted with it. The streamer still reports every placed static and every unloaded block through `gfxWorldHooks` (`dreamweave/gfx/worldHooks.ts`), whose `impl` is now a no-op: re-attach the feed there.

## 7. Elemental weapon lights

**REINSTATED under acgl2 (weapon glow only; branch `acgl2-enh-e7`).** A wielded weapon whose UiEffects name an element (Fire, Lightning, Frost, Acid), and a launched missile in flight that has one, carry a light in that element's colour: intensity 1.8, range 8, 0.6 m up the held item's own axis (a missile's is at its origin), the colours of the old `elementLightColor`. The `lights` effect is the switch: Medium and High, the Graphics panel is unchanged. It lives in four places:
- the host adapter `dreamweave/acgl2/weaponGlow.ts` (`WeaponGlowAdopter`) finds the carriers: the object feed's held copies (`ObjectFeed.forEachHeldCopy`, every 15 frames, the old scan's cadence) and `liveProjectiles` (every frame, so a landed missile goes dark at once), and hands acgl2 `ServerObjects.setGlow(h, def)`. UiEffects order as before: the player's own equipment list, then the server object's mirror, then what CreateObject sent;
- acgl2 poses the light with its object (`ServerObjects.setGlow` / `collectGlow`, `world/ServerObjects.ts`): a held item's follows the holder's part, so no mesh is walked and nothing is re-posed by the host;
- BOTH light tables take it, so the light follows the player between indoors and outdoors: the outdoor glow region (`world/GlowLights.ts` `GlowIndex.setWeapons`: ranked with the lamp statics into the same 8 slots, as the old `LightPicker` did, read per fragment by `land` and `mesh`) and the env cells' dynamic lights (`Acgl2.prepareCells`: the weapon joins the dynamic list the cell geometry and the objects in the cell take their sets from, `OBJECT_LIGHT_SLOTS` 8 per set);
- the gain: `FrameInput.weaponGlowGain`, written from `glowRecord.weaponGain` by `dreamweave/acgl2/glowHost.ts`.

Not reinstated: the player's night light (it waits for an owner description). Deliberate differences from the three.js build: (1) the gain. The old build applied the sky-clock daylight gain to every light it picked, so a torch-bearer indoors at noon barely glowed; the weapon gain is the daylight gain outdoors and the NIGHT gain (0.8) while the viewer is in an env cell (sealed interior or the indoor view of a building), because no sun reaches a cell. The gain does not step at a doorway: `GlowHost` ramps it between two non-zero targets over `WEAPON_GAIN_RAMP_S` (0.4 s; a default, changeable), and the effect going off or on is exact. (2) Indoors the light is a retail D3D point light (the cell program's per-vertex loop: `colour x max(0, N.L) / d` inside the range), not the old per-pixel wrapped-Lambert squared falloff, which only the outdoor glow region keeps (`GLSL_GLOW_TERM`). (3) The old build kept an off-screen wielder's light on (`perf/offscreenLightKeep.ts`). The acgl2 feed has no off-screen suppression to exempt: a holder it declines for a frame (`rc.drawn` false, a culled cell, Hidden) is unfiled with its lights KEPT at the last pose (`ServerObjects.hide`, retail's rule), and a holder that leaves the world or loses its cell takes the light with it (`hide(h, true)`). So a glowing wielder that is declined while it walks on shows its light at the place it was last posed until it is drawn again. Not checked live. (4) A glow in a sealed interior is not written to the glow region (the land and mesh programs draw nothing there).

The original text of the deleted feature:

- **Looks like:** a wielded weapon with a fire, lightning, frost or acid glow lights up its surroundings in that colour, and a launched missile keeps its glow in flight.
- **Presets:** Medium, High (`GfxSettings.ts:22`, effect `lights`).
- **Code:** [`lights/weaponLights.ts:29-40`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/lights/weaponLights.ts#L29-L40) (element flags, intensity 1.8, range 8, scan every 15 frames); switch [`install.ts:219`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/install.ts#L219) (`weaponLights`).
- **Cost:** not measured. Discovery runs every 15 frames (`weaponLights.ts:40`), positions are read every frame.
- **To reinstate:** same route as section 6: extra entries in acgl2's light table, fed from the host's wielded-item scan (the scan was host-side and is deleted too; it read server objects, which acgl2 does not own, so it would be rewritten against the acgl2 object feed).

## 8. Per-pixel lighting (`smooth`)

- **Looks like:** the sun's light on terrain and objects, and dungeon torch pools, are worked out per pixel instead of per vertex, so lighting edges look smoother and torch pools are round instead of faceted.
- **Presets:** High only (`GfxSettings.ts:23`, effect `smoothing`).
- **Code:** [`smooth/index.ts:267`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/smooth/index.ts#L267) (`createSmoothStep`; pool constants at [`:75-114`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/smooth/index.ts#L75-L114); kinds at [`:66`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/smooth/index.ts#L66)).
- **Cost:** not measured.
- **To reinstate:** a shader step that moves part of acgl2's `vertexLight` (`shaders/common.ts:182`) into the fragment stage for land, mesh and cell programs, with the normal passed as a varying. This is the largest change of the group: it alters retail's per-vertex lighting model that acgl2 reproduces on purpose, so it would need to be switchable per frame.

## 9. Foliage alpha-to-coverage

**REINSTATED under acgl2** (branch `acgl2-enh-e9`): the effect is on exactly when `GfxFrameContext.effects.foliage` is (Low, Medium, High; the Graphics panel is unchanged). The host hook `dreamweave/acgl2/foliageHost.ts` writes the three-free record `packages/world-geom/src/records/foliage.ts`, which `dreamweave/acgl2/frameInput.ts` hands to acgl2 as `FrameInput.foliageA2c`. Two parts, both in acgl2:

- **The edge.** `makeA2cPipelines` (`packages/acgl2/src/draw/Pipelines.ts`) swaps the mesh and cell CLIP pipelines for an alpha-to-coverage variant: the same program with `u_pass` 3 (`shaders/mesh.ts`, `shaders/cell.ts`, and their `gl_DrawID` variants: no extra program), `SAMPLE_ALPHA_TO_COVERAGE` on (`ExecPipeline.alphaToCoverage`), the old build's CENTRED coverage ramp as the fragment alpha (`GLSL_A2C_COVERAGE`, old `foliage/ramp.ts`), and the old blend change (ONE / ZERO for the colour, old `foliage/a2c.ts`). It is used only when the target the world lists draw into is multisampled: `DrawTarget.samples` when the host gives it, else GL's `SAMPLES` for the bound framebuffer, asked once per (framebuffer, size). Into one sample the standard table is used and the hard alpha test stays.
- **The mips.** `packages/acgl2/src/gl/CoverageMips.ts` (old `foliage/mipCoverage.ts`) and `TextureArrays.setCoverageMips`: a cut-out layer (an image an alpha-tested surface uses, marked by `ModelLib` with retail's reference, 100 paletted or 200) draws from a chain whose alpha keeps level 0's share of texels above the reference. Built at 4 ms of estimated work a frame, uploaded as levels 1 and up; off puts the box chain back.

Not reinstated: the old debug switches (`foliageAA`, `foliageAABlend`, `foliageAACentered`, `foliageAAMips`, `foliageMipsSync`) and the gfx-ab expectation rows that used them; the three.js material sync and the shadow-caster alpha-test patch (acgl2's shadow pass alpha-tests with the surface record's own reference). Deliberate differences from the old build: the RGB of a coverage level is the plain gamma-space box chain (acgl2 filters in gamma space like retail; the old build averaged in linear light), the blend keeps the target's alpha (ZERO / ONE on the alpha channel), and the cell clip pipeline gets the variant too (the old build covered every clip-list material).

The text below is the original deleted feature.

- **Looks like:** the edges of tree and bush leaves, fences and grilles are antialiased instead of jagged and shimmering.
- **Presets:** Low, Medium, High (`GfxSettings.ts:21`, effect `foliage`).
- **Code:** [`foliage/index.ts:31`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/foliage/index.ts#L31) (installer), [`foliage/a2c.ts:114`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/foliage/a2c.ts#L114) (`applyCutoutA2c`) and [`:154`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/foliage/a2c.ts#L154) (`syncCutoutA2c`), plus [`foliage/ramp.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/foliage/ramp.ts) and [`foliage/mipCoverage.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/foliage/mipCoverage.ts).
- **Cost:** not measured. The header (`foliage/index.ts`) records one extra compiled program variant per clip-surface program.
- **To reinstate:** a pipeline state change plus a shader tweak on acgl2's clip pass (`PIPE_MESH_CLIP`, `packages/acgl2/src/draw/Pipelines.ts:18`; the discard is at `shaders/mesh.ts:70`): enable alpha-to-coverage and a sharpened alpha, and change the blend as `a2c.ts` does. It only does anything when the target is multisampled (`a2c.ts:91`, `drawTargetMultisampled`). Not a post pass. Status in the tree: the installer is unwired but `foliage/` stays, because the cut-out batch and the shadow casters still import it (see the note at the top).

## 10. Far shading

- **Looks like:** distant hills keep their slopes and shading instead of flattening, because far (reduced detail) terrain blocks are lit from the full-resolution normals.
- **Presets:** Low, Medium, High (`GfxSettings.ts:21`, effect `farShading`).
- **Code:** [`farshading/index.ts:17`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/farshading/index.ts#L17) (installer; it only tells the terrain host to build the reduced blocks with full-resolution normals).
- **Cost:** not measured.
- **To reinstate:** a mesh-build option in acgl2's terrain LOD build (`packages/acgl2/src/world/Terrain.ts`): compute the vertex normals of a reduced block from the full-resolution grid. No shader or pass change.

## 11. Water: flow and sky tint (level 1)

- **Looks like:** water textures drift and flow in the direction the water runs, and carry a subtle sky tint that depends on the viewing angle.
- **Presets:** Low, Medium, High (`GfxSettings.ts:21`, effect `water`).
- **Code:** installer [`water/index.ts:85`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/index.ts#L85) and [`:229`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/index.ts#L229); level rule [`water/contract.ts:21`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/contract.ts#L21) (`waterLevel`); shader patch [`water/patch.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/patch.ts), [`water/materials.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/materials.ts); the per-vertex field the flow is read from [`water/field.ts:55`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/field.ts#L55) (`WaterField`) and [`water/fieldTexture.ts:81`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/fieldTexture.ts#L81).
- **Cost:** design notes in `docs/superpowers/plans/2026-12-02-enhanced-water.md:205-210`: the field drains at most 1 ms per frame while loading and is 0 at steady state; levels 1 and 2 add per-water-pixel samples. No measurement.
- **To reinstate:** a shader step in acgl2's land program (`packages/acgl2/src/shaders/land.ts`) for the water terrain types 0x10-0x14, plus a small data texture built on the CPU from the loaded blocks (the water field). Terrain geometry does not change.

## 12. Water: sky reflection, ripples, sun and moon glint, shore foam (level 2)

- **Looks like:** water reflects the real sky (clouds, sun, moon, stars) with a Fresnel falloff, shows ripples, sun and moon sparkle, white foam along the bank, and a depth tint that darkens away from the shore.
- **Presets:** Medium, High (`GfxSettings.ts:22`, effect `waterdetail`).
- **Code:** sky capture [`water/skyCapture.ts:194`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/skyCapture.ts#L194) (`WaterSkyCapture`, a 128 px cube refreshed about every 0.5 s, [`:54-56`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/skyCapture.ts#L54-L56)), created at [`water/index.ts:126`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/index.ts#L126); moon glint [`water/moonGlint.ts:52`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/moonGlint.ts#L52); foam, ripples and depth tint in [`water/patch.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/patch.ts).
- **Cost:** not measured. The sky cube is six small renders every 0.5 s (constants at `water/skyCapture.ts:54-56`).
- **To reinstate:** a shader step in the land program for water, plus a separate render for the sky cube. acgl2 already draws the sky itself (`packages/acgl2/src/sky/SkyPass.ts`), so the cube could be six small renders of that pass into a cube target. The foam, ripple and depth-tint parts need the water field from section 11.

## 13. Water: planar mirror (High)

- **Looks like:** at High, still water also mirrors nearby terrain and buildings, drawn from a reflected camera. Water at other heights falls back to the sky reflection of section 12.
- **Presets:** High only (`GfxSettings.ts:23`, effect `watermirror`).
- **Code:** [`water/mirror.ts:247`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/mirror.ts#L247) (`WaterMirror`), created at [`water/index.ts:145`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/index.ts#L145); visibility and height choice in [`water/mirrorVisibility.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/mirrorVisibility.ts), [`water/mirrorMath.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/water/mirrorMath.ts).
- **Cost:** the design set a cap of +0.5 ms CPU at river-noon, with three levers if over: quarter resolution, render every second frame, terrain only (`docs/superpowers/plans/2026-12-02-enhanced-water.md:327-331`). That is a budget, not a measurement; the quarter-resolution and every-second-frame levers are in code (`water/mirror.ts:54-59`).
- **To reinstate:** a separate render. It draws terrain and building pools from a reflected camera into its own target, then the water shader samples it. In acgl2 this would be a second `drawOpaque`-style pass with a mirrored view (acgl2 already supports a second viewport, `packages/acgl2/README.md` "Second viewport and the portal tunnel (A4.8)"), plus the shader step from section 12. It is the most expensive item to bring back.

## 14. Haze colour tint and its sky probe

- **Looks like:** distant terrain fades toward the colour of the sky just above the horizon (warm at dusk, blue by day) instead of a flat grey fog colour. The tint is capped so it never brightens the fog colour by more than 15 percent. Haze reach (how far out the fog ends) is NOT dropped; only this colour half is.
- **Presets:** Low, Medium, High (`GfxSettings.ts:21`, effect `haze`).
- **Code:** shader step [`haze/shader.ts:113`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/haze/shader.ts#L113) (`createHazeStep`; strength `HAZE_K` 0.6 at [`:41`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/haze/shader.ts#L41), luminance cap at [`:51`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/haze/shader.ts#L51)); sky probe [`haze/probe.ts:37`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/haze/probe.ts#L37) (`HazeProbe`, 16 px cube, refreshed about every 1 s, [`:29-31`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/haze/probe.ts#L29-L31)); wired in [`haze/index.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/haze/index.ts) (frame hook at [`:245`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/haze/index.ts#L245), installer at [`:271`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/haze/index.ts#L271)). Reach lives in [`haze/fogReach.ts`](https://github.com/Awful-Waffle-Rofl/dreamweave-web/blob/95ea11c5aaa5347dfd92591319c4242ea5742896/packages/renderer/src/dreamweave/gfx/haze/fogReach.ts) and is kept.
- **Cost:** not measured. The probe is six 16 px face renders about once a second.
- **To reinstate:** a shader step in acgl2's fog mix (the fog colour is mixed per fragment in the land, mesh and cell programs from `Frame.fogParams`, see `packages/acgl2/README.md` "Colour and fog"), plus a small probe: a 16 px cube of acgl2's own sky pass, sampled along the view ray at the horizon band. A cheaper variant would take one horizon colour from the sky gradient instead of a cube, which is a different look, not the same effect.

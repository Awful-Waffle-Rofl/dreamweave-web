# Rain roof cover and default-on: design and implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** the falling drops (docs/superpowers/plans/2026-12-31-rain-drops-trial.md) stop at roofs, porches and eaves, and replace the two rain sheets on Low, Medium and High. Classic keeps the sheets.

**Owner decision, 2027-01-01:** yes to both. Roof cover lands first, so no build turns the drops on without it.

**Architecture:** one small depth map (the "cover map") of what stands between the sky and the ground near the camera, drawn with the shadow caster program from above along the rain's own slant.
The `rain` vertex shader reads it once per drop and drops the streak when something is above its head. The map is fixed in the world and redrawn only when the camera has moved a step or a loaded object changed, so most
frames pay one texel fetch per vertex and nothing on the CPU.

**Tech stack:** TypeScript, WebGL2 / GLSL ES 3.00, vitest.

## Design

- **Slant, not straight down.** The drops share one direction, so a drop is covered when the line back along the velocity meets something. The map is a shear: with `kx = windX / fall`, `kz = windZ / fall`,
  `u = x + kx * (y - yr)`, `v = z + kz * (y - yr)`, depth = height. A porch is then wet on the windward edge and dry behind it.
- **Size.** 80 x 80 m, 512 x 512, `DEPTH_COMPONENT16` (0.5 MiB), 0.156 m a texel. The drop box reaches 13.5 + 16 = 29.5 m from the camera in x and z and the slant adds up to 4 m (the reference height snaps too), so a map centred within 6 m of the camera holds every drop
  (38.7 < 40). The centre snaps to 10 m (64 whole texels), so a texel never moves in the world, and it holds until the camera is 1 m past the step line, so a camera rocking on a line redraws nothing.
- **Height range.** From 20 m below to 110 m above the snapped camera height (10 m steps).
- **What covers.** Static parts of 1 m and more (`CASCADE_FAR` in `world/PartCaster.ts`): buildings and placed objects. Not scenery (`PART_SCENERY`: rain falls through trees), not creatures, players or other server objects, not terrain.
- **When it is redrawn.** The snapped centre changed, the wind or fall speed changed, or the world's static parts changed since the last draw. Never more than once a frame, and a change of static parts alone at most every 250 ms while blocks stream in.
- **Failure.** No map (allocation failed, shadow program not linked, a throw): the drops draw uncovered, as in the trial. One `console.warn`.
- Rejected: physics ray casts per drop (CPU), the sun's shadow map (High only, slanted with the sun), a height grid read from the collision data (no data for decorative roofs, CPU).
- Non-goals: splashes, wet ground, snow, drops seen through a window or door from indoors (the back sheet stays there, as in retail).

## Global Constraints

- With no rain asked for: no GL object, no extra GL call, no allocation, every existing program's source unchanged. With rain asked for and a group with no rain: no map is drawn.
- No per-frame allocation (`packages/acgl2/README.md` "Allocation rules"), redraw frames included once the record list has its working size.
- World fixed and far from the origin: the map matrix is built in doubles; no absolute world coordinate reaches float32.
- The sun shadow must be unchanged: same records, same uniforms, same map, on a frame with both. The two share the `shadow` / `shadowSway` program, so each sets `u_lightVP` before its own draw.
- The cover is drawn before the frame's world target gets its first draw, never in the middle of it.
- All 16 fragment texture units are taken: share one the way `gl/Units.ts` documents `SOFT_DEPTH_UNIT`, with a test that no program samples both.
- ASCII hyphens only. No private paths, addresses or credentials: the repository is public.

## Review Focus

1. Standing under a porch, looking out: dry inside, rain outside, edge on the windward side.
2. Running through a town: no visible jump of the covered area when the map is redrawn (Task 1: texels fixed in the world).
3. Arriving by portal while blocks still load: the cover follows within 250 ms of the last block (Task 1).
4. High preset with sun shadows and rain in one frame: the shadow is unchanged (Task 1).
5. Classic, the 1999-era edition and a page with no Enhanced Graphics: the sheets, no `rain` program compiled (Task 2).

---

### Task 1: roof cover (`packages/acgl2`)

**Files:**
- Create: `packages/acgl2/src/rain/RainCover.ts`, `tests/verify-acgl2-rain-cover.ts`
- Modify: `packages/acgl2/src/rain/{contract,RainPass}.ts`, `packages/acgl2/src/shaders/rain.ts`, `packages/acgl2/src/index.ts`, `packages/acgl2/src/world/World.ts` (a counter of static changes, if none exists), `packages/acgl2/src/gl/Units.ts`,
  `packages/acgl2/README.md`, `packages/renderer/src/dreamweave/acgl2/switch.ts` (the `cover` field of the knob), `tests/_harness/acgl2RainRig.ts`, and the existing tests that pin what changed

**Interfaces:**
- `RainInput.cover?: 0 | 1 | 2` (absent = 1): 0 no cover, 1 cover, 2 cover redrawn every frame (for measuring).
- `contract.ts`: `RAIN_COVER_SIDE_M = 80`, `RAIN_COVER_TEXELS = 512`, `RAIN_COVER_STEP_M = 10`, `RAIN_COVER_DOWN_M = 20`, `RAIN_COVER_UP_M = 110`, `RAIN_COVER_MIN_MS = 250`.
- `Acgl2.rainStats` gains `coverRecords` (of the last redraw) and `coverDraws` (redraws so far).
- `shaders/rain.ts`: `GLSL_RAIN_COVERED` with a helper `glslEval.ts` can run: from the sheared map coordinate, the drop's depth and the stored depth, whether it is covered (outside the map: not covered; slack 0.05 m), and a JS twin for tests.

- [ ] **Step 1: failing tests**, in the manner of the rain and shadow tests:
  - matrix: a roof point and the drop path through it land on the same texel for winds (2, 1.5), (0, 0) and (-6, 3); at camera (40123.4, 61.2, 31987.6) the error is under 0.01 m.
  - every drop of the box, at every yaw in 10 degree steps and with the camera anywhere in its 10 m cell, falls inside the map.
  - covered: under a 4 x 4 m roof 3 m up; not covered: above the roof, beside it, on the windward edge (within 3 m * k); covered past the leeward edge by the same length.
  - records: a building and a 1 m static are in; scenery, a creature, a server object, a 0.5 m static and a part outside the box are out; clip surfaces go through the clip pipeline.
  - redraws: none while the camera stays in its step; one on crossing it; one after a static part is added or removed, held to one per 250 ms; none in a group with no rain, with rain off, or indoors; each frame with `cover: 2`.
  - `cover: 0`, a failed allocation and a throw: the drops draw uncovered, one warning, `healthState.ok` true.
  - one frame with the sun shadow and the cover: the shadow's records, `u_lightVP` upload and draw calls equal those of the same frame with rain off.
  - 200 warm frames allocate nothing, a redraw every 10th included.
  - context loss and restore, rain off and on: the map and framebuffer are released and made again, no deleted object is bound.
- [ ] **Step 2:** run, expect failures. **Step 3:** implement. **Step 4:** these tests, every `tests/verify-acgl2-*` file, `npx tsc -p tsconfig.json --noEmit` and `npx tsx tools/glsl-compile-check.ts` pass.
- [ ] **Step 5:** mutation proofs: drop the shear, drop the static-change trigger, include scenery; each must fail a test. **Step 6:** commit.

### Task 2: on for Low, Medium and High (`packages/renderer`)

**Files:** `packages/renderer/src/dreamweave/gfx/rain.ts` (new), `dreamweave/acgl2/{switch,install,optionSources,programPlan,earlyPrograms}.ts`, `packages/renderer/src/main.ts`, `packages/acgl2/README.md`, tests.

- `rainDropsOn(active: GfxPreset): boolean` = `active !== 'classic'`. No Config row: the Weather option still turns all rain off, and Classic is the way back to the sheets.
- `rainInput(knob, on)`: `null` or absent follows `on`; `true` or an object forces the drops on, `false` forces them off. `?acgl2rain=0` (`off`, `false`, `no`) forces off, `1` on, as `?acgl2far`.
- The early program plan and `prepare` get the same answer, so the program links under the front door or the tunnel.
- Lands after Task 1.

### Task 3: measure and show (orchestrator)

- [ ] Paired run on the RX 570, 1080p, Low and High, in a town: no cover, cover, cover redrawn every frame, still and running. Bar: still, under 0.02 ms more card time and no CPU change; one redraw under 1 ms of CPU.
- [ ] Captures under a porch and beside an eave, before and after.

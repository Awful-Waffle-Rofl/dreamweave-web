# Particle motion on the graphics card: design (2026-12-28)

Owner go-ahead: 2026-12-28. Behind the page switch `gpuparticles`, on by default since the live check in section 6 (results at its end); `?gpuparticles=0` turns it off. Builds on the off-camera skip (`?offcameraparticles=`, "option A" below).

**Baseline.** All citations are `origin/main` at `9daaacec1` unless marked.
- **[A]** = the uncommitted option A tree, the branch `perf/offcamera-particles`.
- **[census]** = my one-off DAT count over the end-of-retail `client_portal.dat` (2022 emitters with a hardware mesh).
- **[lab]** = the local result file of that run.

## 1. Problem and goals

Particles whose blend needs no order should cost the CPU only at birth, plus one small header per drawn emitter per frame.

**The increment over A is what you are buying: about 3.15 ms facing the fight (3.54 - 0.39), but only 0.4 ms facing away (3.79 - 3.38)** [obs lab]. Both are upper bounds, because the lab arm had no shader.

Non-goals:
- order-dependent alpha emitters
- viewport and sky layers
- merging draws (a later step)
- any change to simulation, random stream, emission or culling rules

## 2. Current state

**Simulation**
- Position is closed-form in age (`packages/world-geom/src/particleKinematics.ts:473-520`), and spin exists only for types 4, 9 and 11 (`:530-552`). Nothing needs integration, so a birth record is sufficient.
- State objects are pooled (`:361`). Kills happen only at expiry (`:279-288`) or when the parent is gone (`:247-251`).

**Layout and draw**
- `layoutEmitter` picks the degrade level, turns billboards, sorts and writes 9 floats per particle (`packages/acgl2/src/particles/Particles.ts:877-1027`).
- Each record re-points 3 instance attributes and issues one draw (`:1147-1154`, `:1230-1231`).
- `u_draw.x` is always 0 for particles (`:1229`), so it is free to use.

**Alpha interleave**
- Particle records merge into the world alpha list by emitter distance (`packages/acgl2/src/index.ts`, `executeWithParticles`, from about `:2466`).

**Option A**
- A adds `boundInto`, `outputsStale`, `ensureOutputs`, `nextExpiry` and the switch `offcameraparticles` [A]. This design uses those names.

**Eligibility over the DAT** [census]

| Case | Emitters | Path |
|---|---|---|
| Eligible (one mesh, one mode, no order needed) | 1594 (79%) | GPU |
| Order-dependent blend | 419 (21%) | CPU |
| Several meshes, but no order needed | 9 (0.4%) | CPU |
| Oscillation or spin over 100 radians in a life, or lifespan of 256 s or more | at most 26 (1.3%), overlaps the rows above | CPU |
| Billboard modes 3 and 4 | 0 | CPU |

These features are too common to exclude, so the shader must handle them:
- spinning types: 306 of the eligible
- Swarm and Implode: 454 of the eligible
- non-zero sort centre: 1428 of all
- INVALID end level: 1815 of all
- smallest scale under 0.3, where the distance cut bites: 1599 of all

## 3. Options

- **A. Records as instance attributes.** Six pointer calls per draw, and births land scattered, so there is one upload call per birth. Rejected.
- **B. Rewrite an emitter's whole live set into a ring at each birth.** One upload and no slots, but emitters that emit often are also the large ones, so much of the per-particle work returns. Rejected.
- **C. A record texture written by one GPU scatter pass, plus a header texture (recommended).** One buffer upload and one points draw per frame, whatever the number of births.

A plain dirty-row upload does not work here. About 225 births a frame [obs lab] would dirty nearly every row, roughly 2 MB per frame [drv].

## 4. Design

### 4.1 Data layout

**Record store.** `RGBA32UI` texture, 6 texels (96 bytes) per slot, 170 slots per row, since the data-texture width is capped at 1024 (`Capabilities.ts:69`). Floats are stored as bits. RGBA32UI is colour-renderable in core WebGL2, so no float-render extension is needed [rec]; the repo already self-checks fetching it (`Capabilities.ts:6`).

| Texel | xyz (AC axes) | w |
|---|---|---|
| R0 | `p0` | birth - epoch |
| R1 | `V1` | lifespan |
| R2 | `V2` | start scale |
| R3 | `V3` | final scale |
| R4 | birth quaternion (xyzw) | |
| R5 | start trans, final trans, generation (uint) | spare |

**Header.** `RGBA32UI`, 6 texels per drawn emitter, one contiguous `texSubImage2D` per frame:

| Texel | Content |
|---|---|
| H0 | anchor - camera (subtracted in f64); clock - epoch |
| H1 | live parent quaternion |
| H2 | shared heading point - camera; shared distance (negative = per particle) |
| H3 | sort centre; cut threshold T |
| H4 | base slot, flags, generation (uints); distance cap |
| H5 | decision origin - camera; degrade distance |

**How a draw finds its data.** `u_draw = (header index + 1, surface slot)`, and the slot is `base + gl_InstanceID`. `u_draw.x = 0` means today's attribute path. A GPU-path draw therefore costs one uniform and one draw call, against up to three pointer calls more today.

**One program, not two.**
- Add `ShaderParams.particleGpu` and branch inside `particleVertex`. Absent, the program text is byte-identical to today's.
- The soft, grade and vivid variants then follow without extra programs (`shaders/softDepth.ts:87`, `shaders/gradeInline.ts:16-19`), and CPU and GPU emitters can interleave without program switches.
- GPU records use `recInst = 0`, so the enabled attribute arrays stay valid. The instance buffer always holds at least 240 instances, the DAT's largest `maxParticles` [census].

**Texture units.** All 16 are taken and a test enforces 0..15 for `TEX_UNIT_*` (`tests/verify-acgl2-texture-units.ts`). Use 16 and 17 under other names (`PARTICLE_REC_UNIT`, `PARTICLE_HEAD_UNIT`), vertex stage only. Gate on `MAX_COMBINED_TEXTURE_IMAGE_UNITS >= 18`; WebGL2 guarantees 32 [rec].

**Slots**
- Each pooled `ParticleState` gets a permanent `slot`, its creation index. The pool already caps the count at `maxParticles`, so no per-particle free list is needed.
- An emitter gets a power-of-two block (minimum 8) from size-class free lists, at its first in-view draw. The block is freed on `destroy`.

**Holes**
- The draw count is `liveSlots` = highest live slot + 1, refreshed in A's kill scan and at each spawn.
- The shader collapses a slot when its generation differs from the header's, or its age is at or past its lifespan.
- The generation changes when a block is allocated, re-anchored or re-epoched. Without it, an old record could come back to life after an epoch move.

**Upload.** Walk `particles` from the end while `serial > uploadedSerial`. Use a new `spawned` serial, not `totalEmitted`, which also counts emissions that were never made (`particleKinematics.ts:322-324`).

**Scatter pass.** One 100-byte instance per birth, drawn as `drawArraysInstanced(POINTS, 0, 6, n)`. Run it at the end of `Particles.beginFrame`, before any target is bound (`index.ts:1925`), through `GlStateCache`.

**Growth.** Start at 16384 slots (1.6 MB) and double up to 131072 (12.6 MB). Growing makes a new texture and re-uploads live particles. Past the maximum, that emitter stays on the CPU path.

**Lost context.** Drop the textures and reset every `uploadedSerial`. The CPU still holds all particle state.

### 4.2 Draw calls

Keep one draw per emitter and mesh batch.

**The position of an additive emitter does matter.** An alpha surface drawn after it dims it by (1 - alpha); one drawn before it does not. So GPU emitters keep today's sort key and interleave.

A merge is legal only inside an unbroken run of additive records: no world alpha record, order-dependent particle record, land/cell change or scissor change in between. It is a later step (PR 5), and PR 3 adds the counter that says whether it is worth doing.

### 4.3 Precision

| Quantity | Relative to | Error |
|---|---|---|
| Position | per-emitter f64 anchor; re-anchor past 1024 m | under 0.2 mm [drv] |
| Clock | per-emitter epoch; re-epoch past `256 + (h & 63)` s | about 0.03 ms, 0.6 mm at 20 m/s [drv] |
| Raw clock after 3 h, if not re-based | - | about 1 ms, 20 mm at 20 m/s [drv] |
| Oscillation and spin phase | limited to 100 radians | under 2 mm at 2 m radius [rec, D3D sine precision] |

- **World-frame particle:** `p0 = origin + cell + offset - anchor`.
- **Parent-local particle:** `p0 = offset`, and H0 carries the live frame origin. Cell offsets come only from the sky frame source (`PhysicsScriptPlayer.ts:163`), which is never adopted.
- **Held clock:** `holdFrozen` moves neither the clock nor births (`:267-270`), so it needs nothing. With `effectsfrozen=0`, births are rewritten each frame (`:253`), so that branch must bump a `rewriteGen` that forces a re-upload.

**The GPU path will be more accurate than today's.** Today's outputs are f32 world positions with 3.9 mm steps at 49,000 m. The two paths therefore cannot be byte-identical far from the origin.

### 4.4 Particle types and features

Fold the types on the CPU at pack time into three motion shapes:

| Types | Shape | V1 | V2 | V3 |
|---|---|---|---|---|
| 0, 1, 13 | 0: `p0 + V1 t + V2 t^2/2` | 0 | 0 | 0 |
| 2, 12 | 0 | A | 0 | 0 |
| 3, 8, 10 | 0 | A | B | 0 |
| 4, 9, 11 | 0, plus spin | A | B | C (spin) |
| 6 Explode | 0 | `C*A.x + (0,0,A.z)` | 2B | 0 |
| 5 Swarm | 1: `p0 + V1 t + V3*(cos,sin,cos)(V2 t)` | A | B | C |
| 7 Implode | 2: `p0 + V1 t^2 + V3 cos(V2.x t)` | B | (A.x,0,0) | C |

| Feature | Where |
|---|---|
| Spin, scale ramp, translucency ramp | GPU |
| Billboard modes 1, 2 and 5 (with the degenerate-direction fallbacks) | GPU |
| Sort centre, shared or own distance, distance cap | GPU, from the header |
| Emitter range, distance bands, sort key | CPU per emitter, unchanged (`measure`, `inRange`, `cameraCy`) |
| Mesh choice between levels | CPU path; eligibility requires one mesh, one mode, and INVALID levels only at the end |
| INVALID cut | GPU: draw when `max(dist/scale - degradeDistance, 0) < T`, with T computed per emitter per frame |
| Soft particles and fog | unchanged; both read only `rel` and depth |

**The band memory (`degradeLevel`) becomes stateless.**
- Rule (decided 2026-12-28): with a character anchor the held rule always applies, `max(max(dist - FX_GAP_M, 0) / scale - degradeDistance, 0) < T`. Without an anchor the plain rule. The start scale plays no part.
- Invariant: a particle today's path draws is always drawn by the new path, and one drawn only by the new path lies less than `FX_GAP_M` (5 m) past the plain cut.
- So the two differ only inside that 5 m ring: today draws there a particle it has already drawn, the new path draws every particle there.

### 4.5 Lifecycle

| Event | Behaviour |
|---|---|
| Frozen or hidden | Not drawn, no header, block kept |
| Stopped, StopParticle | No births; live ones play out from existing records |
| Reaped, disposed | `destroy` frees the block |
| Parent gone | Live count 0, so no draw |
| Leaves and re-enters view | Nothing off view; on return, only live particles not yet uploaded are sent |
| Teleport, relog | Emitters are destroyed and blocks freed; a camera jump only changes H0 |
| A frame acgl2 does not draw | The adopter releases everything (`worldParticles.ts:78-90`); the next frame re-uploads |
| Viewport and sky layers | CPU path, `u_draw.x = 0` |

Turning to face a large fight re-uploads up to about 11k records once. I estimate that at no more than one of today's layout frames [drv]; PR 4 must measure it.

## 5. Build plan

Every PR merges with the switch off until PR 4. Option A must land first.

**PR 1: records, eligibility and a TypeScript mirror (engineer)**
- `packages/world-geom/src/particleKinematics.ts`: add `slot`, `serial`, `spawned`, `liveSlots`, `rewriteGen`.
- New `packages/acgl2/src/particles/GpuRecords.ts`: packing, eligibility and a mirror evaluator.
- New `tests/verify-acgl2-particle-gpu-records.ts`: the mirror against `positionOf` and `orientationOf` for all 14 type values.
- Verify: `verify-acgl2-particles-golden` and `verify-world-geom-particle-kinematics` unchanged.

**PR 2: shader, textures, scatter pass (engineer)**
- New `shaders/particleGpu.ts` and `particles/GpuStore.ts`.
- Edit `shaders/particle.ts`, `shaders/common.ts` (the parameter), `gl/Units.ts`, `gl/ProgramSet.ts` (sampler units), `gl/Capabilities.ts`.
- Add the variant to `tools/lib/glsl-check-acgl2.ts` and a parity scenario to `tools/acgl2-gl-smoke.ts`.
- Verify: `glsl-compile-check`, the parity run (section 6), and a test that the program text without the parameter is unchanged.

**PR 3: integration behind `?gpuparticles=`, default off (engineer)**
- `Particles.ts`: a GPU branch after A's bound test that skips `ensureOutputs`; `prepareDraw`, `drawRecords`, `contextLost`, `remove`; stats `gpuEmitters`, `births`, `holes`, `mergeableRuns`.
- New `packages/renderer/src/dreamweave/perf/gpuParticles.ts` using `pagePerfSwitch`; pass the option through `install.ts:542`; add the acDebug lever in `main.ts` beside A's.
- The page switch decides whether the shader branch is compiled. The live lever sends every emitter down the CPU path without a reload.
- Verify: lifecycle tests for every row in 4.5; the allocation tests stay at 0 B; `npx vitest run tests/verify-test-suite-hygiene.ts`; `ACJS_DAT_DIR` set.

**PR 4: live proof, then default on (orchestrator runs it, worker flips the constant)**
- Verify with section 6, layers 3 and 4. Update the README "Particles" section.

**PR 5, later and only if the counter supports it: merge draws (engineer)**
- Use instanced multi-draw inside legal runs, with its own switch.

## 6. Correctness tests

1. **vitest, every type.**
   - Compare the mirror with the simulation in f64, tolerance 0.1 mm, at ages 0, 0.37 and 0.93 of the lifespan.
   - Use A, B and C with nine distinct non-zero components and a tilted parent quaternion.
   - **To catch a wrong term in one type:** zero each record field in turn and require that type's case to fail, except for a listed set of fields the type does not use.
   - Run the GLSL motion helpers through `glslEval`, supplying `cos`, `cross` and `normalize` through its `ctx.fns`.
2. **Real GL.** Run the actual vertex shader twice on the same emitter, `u_draw.x = 0` and `> 0`, and capture `gl_Position`, `v_fogRel`, `v_light` and `v_alpha` by transform feedback.
   - Cover 14 types, 3 billboard modes, world and parent-local frames, and distances either side of the cut.
   - Limits: 0.2 mm near the origin, 4 mm at 49,000 m, and 0.2 mm against the f64 reference at both places.
   - Include a dead slot, a stale generation, a re-epoch and a grown store.
3. **Live picture.** Add the switch as an arm of `tools/perf-pixel-twin.ts`, which already runs arms on one frozen frame.
   - Near the world origin: at most 2/255 on any pixel.
   - At the fight scene: record the difference and show the owner stills, day and night, at their graphics settings.
4. **Live cost.** 12 paired rounds of off / A / GPU / off2 on the RX 570 scene.
   - **Turn it on only if the gain over A is at least 2.0 ms facing with a confidence interval above 1.0 ms, no loss facing away, and GPU time up by less than 0.3 ms.**
   - Also record the worst frame while turning to face the fight.

**Results (2026-12-28, RX 570, High preset, the fight scene):**
- Layer 2 on an RX 570 and an RTX 4080 SUPER, every case inside its limit: largest error against f64 0.0012 mm over the motion types, 0.13 mm for particles that live across a re-anchor of 1,100 m (RTX only; that case came after the RX 570 run).
- Layer 3, 24 views each by day and by night: 7 views identical, 17 with small differences, at most 2,140 pixels and 30/255 in any view of the three runs. The tool marks all 24 views untrusted and exits 3, because its older particle-cull arm had no emitter to test in this scene; its repeat control was 0 in every view. In the 8 night views saved as pictures, at most 1,712 of 1,215,200 pixels differ, about 90% of them by 1/255 and at most 4 pixels in a view by 10/255 or more. With today's path given positions in f64, the count at yaw 60 to 135 falls from about 1,000-1,700 to about 250-350, and the largest difference in any view from 20/255 to 13/255: most of the difference is today's rounding.
- Not tested: the near-origin limit of 2/255. The f64 run stands in for it and does not meet it everywhere (2 views reach 13/255, 1 reaches 5/255); in the saved pictures such peaks are single pixels at the edge of a glow.
- Layer 4, over A: 2.98 ms saved facing (95% CI 2.74 to 3.21), 0.40 ms facing away (0.25 to 0.55), GPU time +0.16 ms facing. Worst frame after a snap turn 17.7 ms against 20.9 ms.

**Invariants if work is split:** the texel layout, flag bits, shape numbers and generation rule live once, in `GpuRecords.ts`. The shader text imports those constants.

## 7. Risks and unknowns

**What could make the real saving smaller than the bound**
- The lab arm froze each emitter's instance count at its first layout and did no slot upkeep. [obs the throwaway lab branch `perf-lab/particle-options`, `labDrawKept`]
- The scatter pass adds a framebuffer switch each frame. Dropping the pointer calls should offset it. [drv]
- Holes and vertex-stage fetches add GPU work the lab never ran. [drv]
- A fight with more order-dependent emitters than 140 of 1056 gains less. [drv]

**What could go wrong**
- Rendering to and then sampling an integer texture in the same frame may misbehave on some drivers. Add a one-record self-check at start; on failure, use the CPU path. [?]
- A particle can die one frame early or late when its death lands within about 0.03 ms of a frame. [drv]
- Option A is uncommitted, so its names may still change. [obs the option A branch]
- The live fight tool (`tools/perf-event-view.ts`) exists only on the lab branch, and PR 4 needs it. [obs the throwaway lab branch `perf-lab/particle-options`]
- My census approximates the pipeline choice from surface type bits. Eligibility in code must read `lib.batches.pipeline`. [drv]

## 8. Rulings

- The picture need not be byte-identical far from the world origin: a particle may move by a few millimetres because the new path rounds less. Stills by day and night at the owner's graphics settings are compared before the default is turned on.
- Order-dependent blends, viewport layers and sky layers stay on the CPU path.

# Rain drops trial: design and implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** a trial of falling rain drops in acgl2, behind a dev switch that is off by default, in place of retail's two scrolling rain sheets.

**Architecture:** one attribute-less instanced draw (the grass pass's pattern: a program set of its own, created when a frame first asks, released when it stops). The vertex shader computes every drop from
`gl_InstanceID`, so there is no per-drop CPU work and no buffer. Drops live in world space and wrap round a box that follows the camera. The draw sits in `drawSky(t, 1)`, where retail draws its front sheet, so
the `sky1` GPU timer reads today's sheet in one arm and the drops in the other.

**Tech stack:** TypeScript, WebGL2 / GLSL ES 3.00, vitest.

## Design (owner approved 2026-12-31: the "Steady" look, in-game trial)

- Today: GfxObj `0x01004c42` (properties 4, drawn before the world) and `0x01004c44` (properties 5, after it) are two 8-sided cylinders about 113 m round the viewer, additive, no depth test.
- New: 6,000 thin streaks, fall 9 m/s, wind 2.5 m/s, shutter 0.045 s, brightness 0.8, box 32 x 16 x 32 m (x, y, z), depth tested, never written.
- **World fixed:** turning the camera moves no drop. Only the box follows the camera; a drop that leaves one face re-enters at the opposite one, and drops fade near the faces.
- Rejected: a denser sheet texture (still slides with the viewer, still a full-screen blend), CPU particles (per-drop CPU work), a screen-space effect (no depth, no parallax).
- Non-goals of the trial: roof cover (drops fall through porches and eaves), splashes, wet ground, snow, a Config page row, any preset turning it on.

## Global Constraints

- Off by default. With the switch off: no program compiled, no GL object, no extra GL call, no allocation, and every existing program's source text unchanged.
- WebGL2 only. No per-frame allocation with the switch on either (`packages/acgl2/README.md` "Allocation rules": no double passed as a call argument on the frame path).
- The sheets keep drawing until the drops' program has linked; if it fails to link, or the pass throws, the sheets come back for good and one `console.warn` says why. The world is never affected.
- Only the two rain GfxObjs are replaced. Every other weather object (storm Setups, clouds) draws as before.
- ASCII hyphens only. No `Math.random` text anywhere in `packages/`. No private paths, addresses or credentials: the repository is public.

## Review Focus

1. Camera turns with time frozen: every drop still inside the box keeps its world position (Task 1).
2. Far from the world origin (about 40,000 m out): drops stay put to under 1 cm, so the wrap is done in f64 on the CPU, not in the shader (Task 1).
3. Rain that is fading in or out, or a day group with no rain: the drop count follows the sheet's own opacity, and 0 draws nothing (Task 2).
4. Player indoors, weather switched off, a sealed dungeon: no drops, exactly where the front sheet does not draw (Task 2). Map View draws the front sheet today, so it draws the drops too.
5. Context loss and restore, and the switch flipped off and on: no stale GL object is used, and the sheets show in between (Task 2).

---

### Task 1: the drops (`packages/acgl2/src/rain/`)

**Files:**
- Create: `packages/acgl2/src/rain/contract.ts`, `packages/acgl2/src/rain/RainPass.ts`, `packages/acgl2/src/shaders/rain.ts`
- Modify: `packages/acgl2/src/shaders/index.ts` (program name), `packages/acgl2/src/shaders/gradeInline.ts` (`GRADED`), `packages/acgl2/src/gl/LinkQueue.ts` if it lists per-program costs, `tools/lib/glsl-check-acgl2.ts`
- Test: `tests/verify-acgl2-rain-pass.ts`

**Interfaces produced:**

```ts
// contract.ts (import-free)
export interface RainInput { drops: number; fallMps: number; windX: number; windZ: number; shutterSec: number; brightness: number }
export const RAIN_DEFAULTS: Readonly<RainInput>; // 6000, 9, 2.0, 1.5, 0.045, 0.8 (wind 2.5 m/s along (0.8, 0.6), the foliage sway's wind, GLSL_SWAY_CORE)
export const RAIN_MAX_DROPS = 20000;
export const RAIN_BOX_M: readonly [32, 16, 32];
export const RAIN_SHEET_GFX: readonly [0x01004c42, 0x01004c44];
// shaders/rain.ts
export function rainProgramSources(): ProgramSource[]; // one program, name 'rain'
export function rainDropRel(i: number, u: RainUniforms, out: Float64Array): void; // CPU twin of the vertex shader's drop position, camera relative; tests only
// RainPass.ts
export class RainPass {
  constructor(d: RainDeps); // gl, cache, executor, program(), bindFrame(), like GrassDeps
  stage(input: RainInput | null, amount: number, cam: ArrayLike<number>, view: ArrayLike<number>, timeSec: number, heightPx: number): number; // drops to draw; take doubles through fields where README asks
  draw(): number;
  readonly stats: { drops: number; draws: number };
  dispose(): void; contextLost(): void;
}
```

**Maths (decided here):**
- Hash: PCG3D on `uvec3(gl_InstanceID, 7, 91)` and `uvec3(gl_InstanceID, 53, 13)`, giving `r` and `q` in [0, 1)^3.
- Speed factor `s = (17 + floor(q.x * 7)) / 20`: multiples of 1/20, so the fall offset `velocity * time` is wrapped on the CPU at `20 * box` with no seam.
- Box centre, relative to the camera: `C = (fx * 13.5, fy * 5, fz * 13.5)` with `f` the camera's forward vector.
- Camera-relative position: `rel = fract(r + s * fall / box - wrap) * box - box / 2 + C`, where `wrap = fract((cam + C - box / 2) / box)` is computed in f64 per axis. A drop's world position does not depend on `C`, except for which copy of the box it is in.
- Streak: from `rel` back along `-velocity * s * shutter * (0.75 + 0.5 * q.y)`, half width `max(0.0045 m projected, 0.75 px at 1080p scaled by target height, at least 0.8 px)`; alpha is scaled by true width over drawn width, floor 0.3.
- Fade: `1 - smoothstep(0.75, 1, max(|rel - C| / (box / 2)))` times `smoothstep(0.5, 1.8, view distance)` times `0.5 + 0.5 * q.z`; discard to an off-screen vertex when either end is nearer than 0.35 m.
- Light per vertex: `min(u_ambient.rgb + u_sunColor.rgb, 1)`, floor 0.3, plus the lamp glow term (`GLSL_GLOW`, as the grass reads it): close to the approved demo's light at night; by day the same brightness but warmer (blue 0.75 against 0.90), as the game's own sunlight is. Output is not premultiplied: colour `light / m`, alpha `m * a * brightness * (1 - e.x^2) * smoothstep(0, 0.25, e.y) * (1 - smoothstep(0.35, 1, e.y))`, `m = max(0.75, largest light channel)`, blend `SRC_ALPHA, ONE_MINUS_SRC_ALPHA`, so the grade twins work on it as they do on the sky.
- State: depth test `LESS`, no depth write, no cull, triangle strip of 4 vertices.

- [ ] **Step 1: failing tests** in `tests/verify-acgl2-rain-pass.ts`, using the fake GL of the grass pass tests:
  - turning: time fixed, yaw swept 0 to 350 degrees in 10 degree steps at camera (40123.4, 61.2, 31987.6): for each drop in the box for two neighbouring yaws and not wrapped, world position differs by less than 0.01 m; at least 30 percent of drops qualify per step.
  - moving: camera moves 1 m: same assertion.
  - falling: 0.1 s later a drop moved by `velocity * s * 0.1` within 0.01 m, modulo the box.
  - every drop is inside `C +- box / 2`.
  - `stage(null, ...)`, amount 0, and no linked program: `draw()` returns 0 and makes no GL call.
  - amount 0.5 draws 3000, amount 1 draws 6000, `drops: 1e9` draws `RAIN_MAX_DROPS`, NaN fields fall back to the defaults.
  - pipeline: depth test on, depth write off, blend as above; `drawArraysInstanced(TRIANGLE_STRIP, 0, 4, n)` once.
  - the shader text and `rainDropRel` agree: evaluate the shader's position helper with `tests/_harness/glslEval.ts` for 50 instances if it can, else pin both against the same literal goldens.
- [ ] **Step 2:** run it, expect failures for missing modules.
- [ ] **Step 3:** implement. Uniform uploads only (no uniform block).
- [ ] **Step 4:** tests pass; `npx tsx tools/glsl-compile-check.ts` compiles `rain` and both of its grade twins.
- [ ] **Step 5:** commit.

### Task 2: the switch and the sheets

**Files:**
- Modify: `packages/acgl2/src/sky/SkyPass.ts`, `packages/acgl2/src/index.ts` (`FrameInput.rain`, `ProgramPlan.rain`, program set life cycle beside the grass and far sets, the `gradeScratch` list, context loss and dispose, `drawSkyBody` pass 1), `packages/acgl2/src/programPlan.ts`, `packages/acgl2/README.md`
- Modify: `packages/renderer/src/dreamweave/acgl2/switch.ts`, `frameInput.ts`, `programPlan.ts`, `install.ts` (input and `acgl2Info().rain`)
- Test: `tests/verify-acgl2-rain-wiring.ts`, and the existing pins the far scenery change (`ffb1858de`) had to touch

**Interfaces:**
- `FrameInput.rain?: RainInput | null`; `Acgl2.rainStats: { drops, draws, amount, replacing } | null`; `Acgl2.rainFailure: string | null`.
- `SkyPass.rainAmount: number` (after `update`: the largest opacity of a visible `RAIN_SHEET_GFX` object of the group, clamped to 0..1, else 0) and `SkyPass.hideRainSheets: boolean` (both `hasDraws` and `draw`, sky probes included, skip those objects while true).
- `knobs.rain?: boolean | Partial<RainInput> | null`, from `?acgl2rain=1` (also `true`, `on`, `yes`); `rainInput(knob): RainInput | null`, the shape of `farSceneryInput`. It is a dev switch: it applies on whatever preset is active, and a player build ignores the parameter like `acgl2far`.

**Rules:**
- `hideRainSheets` is set each frame, after `sky.update`, to: the frame asks, the program is linked, the pass has not failed, and there is a view matrix. It is false in every other case.
- The drops draw only where pass 1 may draw (`skyAfterOn`, `skyDrawnThisFrame`), and the back sheet (pass 0) is hidden by the same flag, so the two arms never mix.
- Indoors looking out (`playerOutside` false) retail still draws the back sheet through the window. Keep it: when pass 1 will not draw, `hideRainSheets` is false.

- [ ] **Step 1: failing tests** in `tests/verify-acgl2-rain-wiring.ts`:
  - switch off: program list, GL call log and `stats.draws` of a rainy frame equal the same frame with `rain` absent.
  - switch on, program not linked yet: both sheets draw, no drops.
  - linked: no sheet draws in either pass, one instanced draw in pass 1, other weather objects still draw.
  - not a rain group: no drops, no instanced draw. Sheet opacity 0.5: half the drops.
  - player inside, weather off, sealed view: no drops; player inside with weather on: the back sheet draws in pass 0.
  - link failure and a throwing `stage`: one warning, sheets back, `healthState.ok` still true.
  - switch on, off, on: programs and vertex array released and made again. Context loss then restore: same.
  - 200 warm frames allocate nothing, in the manner of `verify-acgl2-grass-alloc.ts` (`tests/verify-acgl2-rain-alloc.ts` if that needs a file of its own).
  - `?acgl2rain=1` gives `RAIN_DEFAULTS`; absent, `0`, empty, and a player build give null; `{ drops: 3000 }` overrides one field.
- [ ] **Step 2:** run, expect failures. **Step 3:** implement. **Step 4:** these tests and every `tests/verify-acgl2-*` file pass, `npx tsc -p tsconfig.json --noEmit` is clean.
- [ ] **Step 5:** mutation proofs: remove the `hideRainSheets` condition, remove the `skyAfterOn` gate, and compute `wrap` in f32; each must fail a test. **Step 6:** commit.

### Task 3: measure it (orchestrator)

- [ ] Paired run on the RX 570 machine at 1080p: today against drops, interleaved in one session, Low and High, at `eastham-square-night` and `eastham-square` with day group 15 and weather on. Read `sky0`, `sky1` and CPU frame time. A third arm with 12,000 drops shows how the cost grows.
- [ ] Captures of both arms in the same spots, and a turning capture, for the owner.
- [ ] Go / no-go is the owner's. Proposed bar: `sky0 + sky1` with drops no higher than today on both presets, and CPU unchanged within noise.

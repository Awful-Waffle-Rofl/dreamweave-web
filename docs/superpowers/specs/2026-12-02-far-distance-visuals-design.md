# Far-distance visuals: sky-matched haze, longer fog by tier, far-block shading, horizon ring (design)

> **Superseded by C4-fg (2026-12-14):** `RetailFog` and three's `scene.fog` are deleted; fog is the three-free record `packages/world-geom/src/records/skyLight.ts` (`skyFog`), read by acgl2's frame input. Text below that names them describes the pre-acgl2 design.

Status: design, 2026-12-02. Owner decisions are marked "(owner)". Everything marked "(my call)" is the
orchestrator's proposal and can be corrected.

## Why

The owner's report: "Distance rendering is generally poor", and the Degrade Distance option at its
maximum does not fix it. Looking far across open country, the hills read as empty green felt that fades
into a pale band with a hard edge, and that band does not match the sky.

Why Degrade Distance cannot help: it only changes object detail, and objects (scenery, statics,
buildings) exist only in the 3x3 landblocks around the player, as in retail (`objectRingRadius` in
`packages/renderer/src/world/LandscapeDrawDistance.ts`). Past that there is only terrain, drawn at
reduced resolution (`landblockDetailReduction`, same file).

A throwaway spike (branch `spike/far-terrain`, local only, never to merge; captures in
`C:\Users\<windows-user>\Documents\dw-far-terrain-spike\review.md`) showed:

- **The retail fog end hides terrain the client already draws.** The Sunny day group's fog runs 150 m
  to 2400 m. At draw distance 15 (about 2.9 km) the client already loads mountains, rivers and valleys
  beyond that. With the fog end pushed to 6000 m and no new geometry, snow-capped ridgelines and the
  river valley appear (`v1-hill-baseline-fog6000-dd15.png`). This is the largest gain on the table, and
  it costs almost nothing.
- **The fog colour does not match the sky.** It is one flat colour per sky keyframe. Distant terrain
  turns into flat white silhouettes against a blue or sunset sky.
- **Far hills look flat.** Coarse far meshes carry coarse normals, so the hills lose their shading.
- **The world ends in a hard edge** at the landscape grid boundary. A horizon ring built from the
  region's coarse height data fills the gap cheaply: 1 draw call and 59k to 80k triangles.
- **Baking far blocks (idea E) does not help, so it is dropped (owner).** A full-detail reference
  capture matched the bake, so the stair-step dirt and river bands are the real terrain data. The bake
  also flattened texture on the nearer rings and froze the water, at a cost of about 83 MB at draw
  distance 15.

## Goals

1. **C+, sky-matched haze with a fog end that grows by tier (owner).**
   - The fog colour follows the sky in the direction being looked at, so distant terrain fades into
     the sky behind it, not into one flat colour.
   - The fog end grows with the tier. Classic keeps the retail values.
2. **D, far-block shading from full-detail normals (owner).** Far terrain blocks get lighting from the
   full-resolution heightfield, so far hills keep their relief.
3. **F, horizon ring on Medium and High only (owner).** A low-poly terrain ring from the edge of the
   loaded terrain out to just past the fog end, so the hard grid edge disappears.
4. **Classic stays pixel-identical to today** (standing gfx rule): every change sits behind a
   GfxEffects flag, and all flags are off on Classic.

## Non-goals

- **E, baked far-block colour maps:** dropped (owner).
- **Water at distance (G):** deferred; the owner is handling water as its own subject.
- **Far trees and buildings (ideas A and B):** not in this design.
- **Retexturing:** no texture re-authoring (owner constraint).
- **Indoor and dungeon fog, and portal space:** unchanged.
- **The upstream (non-DreamWeave) edition:** unchanged, as with every other gfx effect.

## Anti-goals (a failure even if it works)

- **The grid edge becomes visible.** Pushing the fog end past the loaded terrain without a ring behind
  it would expose the exact edge this design removes.
- **Server fog stops working.** An admin environs fog override (`SkyboxRenderer.environOverride`, the
  red/black fog events) must still win, fully and with its retail 20 s blend.
- **Fog pops when the frame-time controller sheds or restores a tier**, or when the draw distance
  steps down adaptively.
- **A frame-time cost that shows up in measure-perf at draw distance 8**, the shipped default.

## Constraints

- **The fog curve stays retail's:** linear range fog (`packages/renderer/src/effects/RetailFog.ts`).
  C+ changes the colour and the end distance, never the curve's shape.
- **Distances:**
  - Draw distances by tier: 5, 8, 11 and 15 landblocks for Classic, Low, Medium and High, at 192 m
    each (`qualityTiers.ts` TIER_ROWS).
  - Distance from the player to the grid edge is about R x 192 m, measured along an axis.
  - The retail camera far plane is 4000 m (SceneManager `DECOMP.camera-far-plane`).
- **Fog is in two places.** The scene background and the fallback gradient sphere both take the fog
  colour today (`SkyboxRenderer.fogTick`, `publishBackground`). Where no geometry draws, they have to
  stay consistent with the new fog colour, or seams appear.
- **The player can pick a custom draw distance**, outside the tiers. Dynamic resolution can also step
  the draw distance down (`adaptedDrawDistance`). The fog end has to follow the EFFECTIVE draw
  distance, not the tier table.

## Approaches considered

**C+, haze colour:**
- (a) **Chosen: an azimuth colour strip.** Sample the sky at the horizon band into a small texture
  (around 64x1, around the horizon), refreshed when the sky changes. The fog shader looks the colour
  up by the fragment's view direction and blends from the keyframe fog colour toward it.
  - Cost: one texture lookup per fogged fragment, plus a tiny re-render on sky changes.
- (b) A single tinted fog colour per keyframe. Cheaper, but the "white silhouette against a blue sky"
  stays wherever the sky differs across the horizon (the sun side against the far side).
- (c) A full atmospheric-scattering model. Far more cost and tuning, and it fights the retail sky
  art.

**D, far-block shading:**
- (a) **Chosen: a small normal texture per far block.** Compute normals from the full 9x9 height grid
  the block already has, and store them in a tiny texture (9x9, or 17x17 interpolated). Coarse blocks
  sample it in place of their vertex normals.
  - Memory: about 0.3 to 1.2 KB per block.
- (b) Send the full-resolution mesh for far blocks. This undoes the retail LOD's triangle savings.

**F, horizon ring:**
- (a) **Chosen: one ring mesh** from the region landblock heights, with one vertex every 2 cells
  (the spike's density). The loaded area is holed out, the ring sits slightly below the real terrain,
  and each vertex gets the average colour of its terrain type's texture. The ring is rebuilt
  incrementally as the player moves.
  - Cost: 1 draw call.
- (b) A periodic impostor: render far terrain into a cubemap or panorama.
  - Rejected: re-render cost, parallax errors when the player moves, and harder fog consistency.

## The design

### New GfxEffects flags

| Flag | Tiers | Covers |
|---|---|---|
| `haze` | Low and up | C+ colour and the longer fog end |
| `farShading` | Low and up | D |
| `horizon` | Medium and up (owner) | F |

These follow `presetEffects` in `GfxSettings.ts`. The flags drive shader compile through
`chosenEffects` like the other Wave C effects, so a shed never recompiles.

### C+, fog end by tier

The target fog end for each tier is my call, to tune by eye against gfx-ab captures:

| Tier | Target fog end |
|---|---|
| Classic | Retail, unchanged |
| Low | 3000 m |
| Medium | 4500 m |
| High | 6000 m |

The fog start scales by the same ratio, as in the spike: `near * newFar / retailFar`.

Targets scale with the retail fog end: target x retailFar / 2400 (owner, 2026-12-02). At night (retail 400 m) that is 500, 750 and 1000 m.

**The effective fog end must never expose the grid edge** (my call; this is how the anti-goal is
enforced):
- With `horizon` on: `min(target, ringOuterRadius - margin)`.
- With `horizon` off: `min(target, max(retailFar, effectiveDrawDistance * 192 - margin))`.

So on Low (draw distance 8, about 1.5 km) the fog end stays at the retail 2400 m, and only the colour
change shows. If Low's grid edge is visible today inside the retail fog, that is retail behaviour and
out of scope (my call).

**Other rules:**
- The camera far plane rises to at least the fog end plus a margin while `haze` is on.
- **The environs override wins.** While `environOverride` is active, the extension fades out with the
  same transition as the override and the override's own fog values apply unchanged.
- **Changes ease in.** Changes to the effective fog end ease over about 1 s, so a tier shed or a draw
  distance step does not pop (my call).

### C+, haze colour

- The azimuth strip is refreshed on sky keyframe changes and at a low rate, around 1 Hz, while the
  sun moves.
- The fog colour is `mix(keyframeFogColour, strip(azimuth), k)`, where k is a tuning constant
  (my call).
- The scene background and the gradient sphere's bottom colour take the same azimuth-aware colour, so
  the edge where terrain meets sky stays seamless.

### D, far-block shading

- The normal texture is computed when a far block's LOD mesh is built (it is cheap and synchronous),
  or lazily on the first draw.
- Full-detail blocks are unchanged.

### F, horizon ring

- **Extent:** from the effective grid edge out to `fogEnd + margin`. At High that is about 6000 m, so
  about 32 landblocks.
- **Rebuild:** incremental and time-sliced when the player changes landblock, never a whole-ring
  rebuild in one frame. The spike's full rebuild took 7 to 17 ms.
- **Ring seam:** the ring and the real terrain must not show a seam where they meet. The spike left a
  pale sliver at that edge in `v1-hill-farbake+horizon-dd8.png`; it may be the seam or distant water.
  The builder investigates it.

### Verification

- **gfx-ab expectation table `--expect far`:**
  - Classic stays identical to today.
  - Each flag differs from the no-flag capture at a vantage with far terrain in view. Use the spike's
    vantage 1: `@teleloc 0xAAB10027 [96 144 126] 1 0 0 0`, heading 80 degrees.
  - A probe row proves the ring draws, as the spike's magenta tint did.
- **measure-perf at draw distance 8 and 15**, on the real GPU, before and after.
- **Environs check:** trigger an admin fog override with all flags on and confirm the override's
  colour and distance apply.
- **Owner look review** of before and after captures per tier, including a sunset time with a
  non-Sunny day group (the spike's Sunny captures could not show a sunset).

## Resolved after the builder check (all "my call" unless marked)

1. **Strip source.**
   - The strip is a real render, not an analytic estimate. A sky-only pass draws the same sky set
     the frame draws (retail dome, clouds, the Veil when on) into a tiny target: a horizon band around
     8 degrees tall at a 64-wide azimuth resolution.
   - Sky materials are unfogged outside environs overrides (`SkyboxRenderer.setFogOverrideActive`),
     so the strip never samples fogged pixels.
   - While an override is active the strip is not used (see 5).
   - Budget: under 0.1 ms GPU per refresh, at around 1 Hz.
2. **Classic** has every flag off, so its fog, far plane and sky are untouched, whatever its draw
   distance.
3. **Ring radius is the input, and the fog end derives from it.**
   - `ringOuter = min(tierTarget + margin, farBudget)`, where farBudget is the far plane below.
     Then `fogEnd = min(tierTarget, ringOuter - margin)`, so nothing is circular.
   - At the world edge, where there is no region data, the ring simply stops. The fog end does not
     shrink there; the open edge sits at the world boundary, as in retail.
4. **Far plane.**
   - While `haze` is on, the far plane is `fogEnd + margin`, eased with the fog end.
   - The sky set is scaled into whatever the frustum is (SceneManager `DECOMP.camera-far-plane`
     comment), so it follows on its own. The builder confirms that with a capture.
   - **Depth precision** at near 0.1 / far about 6.5 km is a named risk: far blend and road
     overlays could z-fight. The builder checks overlay flicker at distance in the High capture. If
     it appears, fall back to a lower High fog end before reaching for a logarithmic depth buffer.
5. **Fog states.**
   - **DisableDistanceFog** (player option): haze is inert. The ring stays, because it is terrain.
   - **Map View** (`fogSystemDisabled`): the ring is hidden.
   - **A keyframe with `worldFog = 0`:** haze is inert. The ring stays, drawn unfogged.
   - **Environs override:** the extension fades out over the override's transition, and the
     override's values apply as retail.
6. **Pass criteria, per effect, on the RTX 4080 via measure-perf --gpu:**
   - **Frame time:** at most +0.5 ms GPU at draw distance 8 and at most +1 ms at 15.
   - **Classic:** gfx-ab `--expect far` passes.
   - **Look:** the owner's look review signs off before each PR leaves draft.
7. **The haze colour applies to every fogged material** (as built: the retail Lambert `landscape` and `object` kinds; interior `envcell`/`cellobject` and non-Lambert materials keep the keyframe fog colour - recorded 2026-12-02 after the PR 1 review). It goes through the shared fog chunk that
   `RetailFog` already patches, so objects and terrain match. The fog start scaling (150 m to about
   375 m on High) is intended: the near ground gets clearer on the higher tiers.
8. **The ring computes its own normals** from its own region-height samples. It shares nothing with
   D's per-block normal textures, so D and F are independent PRs.
9. **Runtime on/off reads `effects`; shader compile reads `chosenEffects`.**
   - A shed eases the fog end toward the lower tier's value. The ring hides only when `effects.horizon`
     goes false (a shed from Medium to Low), and only after the fog end has eased in.
   - The strip lookup is gated by a uniform, so a shed never recompiles.

## Left to the builder

- **Constants:** strip resolution, `k`, margins, and the normal texture size.
- **Plumbing:** how the strip lookup is spliced into three's fog chunk (it must keep `RetailFog`'s
  install idempotent), and how the far plane change goes through SceneManager.
- **The ring's data source:** the spike read landblock heights directly. Reuse the terrain loader's
  cache where it can.
- **PR split.** Suggested: C+ first, since it alone carries most of the visible gain; then D; then F.
  Each PR ships behind its flag, and each needs its own gfx-ab and perf check.

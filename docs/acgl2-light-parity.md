# acgl2 against three.js: why acgl2 reads 3 to 5 percent darker

Question (M1 exit report, section 4 and F6): acgl2 is uniformly darker than the three.js path in mean luminance, including the
far horizon band. Which term is it, and which path is closer to retail?

Tags: `[obs]` measured, `[drv]` inferred from observations, `[rec]` recalled and not checked here.

## Answer in one paragraph

acgl2's lighting equation is retail's and was not wrong. The gap has three parts, none of them a defect in acgl2's light terms:

1. **Texture filtering space (the largest part at the pure-retail tier).** three.js stores world textures as SRGB8_ALPHA8, so the
   sampler decodes to linear light BEFORE it filters, and `generateMipmap` averages in linear light; the result is encoded again in
   the shader. That is brighter than filtering the display-encoded bytes, most where a texture is minified (ground in the distance).
   Retail filters the bytes: the client builds its mip chain with `D3DXFilterTexture` called with filter `0x70005` (D3DX box
   filter plus the three mirror flags, no SRGB_IN / SRGB_OUT bits) in `ImgTex::CreateD3DTexture @ 0053edb0`, and
   `RenderDeviceD3D` has sampler setters only for address mode, filter mode and mip LOD bias (`SetSamplerAddressMode @ 005a3310`,
   `SetSamplerFilterMode @ 005a3350`, `SetSamplerMipmapLODBias @ 005a3410`): no sRGB sampling state. [obs decomp; the D3DX flag
   values are recalled [rec]] So acgl2 (RGBA8, gamma-space chain) is the one that matches retail, and three.js is the one that is off.
2. **Fog shape (small, grows toward the horizon).** Retail is per-vertex linear fog (`FOGVERTEXMODE=LINEAR`, `SetDefaultD3DStates @
   005a3800`); three.js mixes a per-fragment `smoothstep`. Already documented in `packages/acgl2/README.md`; acgl2 keeps retail's. [drv:
   the residual left after part 1 grows from 0.4 percent near the camera to 2 percent at the horizon rows]
3. **Enhanced Graphics steps that three.js runs at Low, Medium and High and acgl2 does not (the rest at Low and High).** The twin
   compares acgl2 with three.js AT THE SAME PRESET, so at Low and High the reference carries the hemisphere ambient tint
   (`gfx/look/hemi.ts`: ambient multiplied by 1.02 / 1.08 / 1.28 looking up, 0.80 / 0.68 / 0.55 looking down), the colour grade,
   haze, far shading, and at High the landscape detail pass, none of which is retail. [obs from the code; the share each one
   contributes is NOT isolated]

Owner ruling is "match retail", so nothing was changed in acgl2's default look. What this PR adds is the measurement switch that
produced the numbers (`?acgl2filter=linear`), and tests that pin retail's gamma-space filtering so it cannot drift to three's.

## Retail light at the twin spot (noon, day group 0, Holtburg)

Computed from the region's sky keyframes at time 0.5 with the exact rules `SkyboxRenderer.getLighting` and `lightTick` use
(ambient level floored at 0.2): sun colour x brightness = (0.752, 0.647, 0.455), ambient colour x level = (0.316, 0.316, 0.350), sun
pitch 67.4 degrees, so a flat ground vertex has N.L = 0.923 and `L = clamp01(ambient + sun * N.L)` = (1.000, 0.913, 0.770).
Red saturates at 1.0, so on flat ground the red channel is the raw texel and the green and blue channels are scaled. [obs: computed
from the dat with a one-off script; the equation is `CLandBlockStruct::calc_lighting @ 00531700`]

## Measurements (live pixel twin, `tools/acgl2-live-twin.sh`, Holtburg `a9b4-census` spot, 6 frames, noon)

Same code, same GPU session type as the M1 report. "three" is the OFF arm, "acgl2" the ACGL2 arm, both inside one page task.
Whole-frame luminance is Rec. 601 over all pixels; "horizon" is rows 18 to 45 percent of the frame over pixels that differ.
`linear` means acgl2 ran with `?acgl2filter=linear` (SRGB8_ALPHA8 arrays, linear-light mip chain, shader re-encode: three's way).

| preset | acgl2 filtering | three lum | acgl2 lum | ratio | mean abs diff | horizon ratio | near-ground R,G,B ratio |
|---|---|---|---|---|---|---|---|
| Classic | gamma (default, retail) | 85.79 | 84.47 | 0.9845 | 1.51 | 0.9667 | 0.988, 0.987, 0.985 |
| Classic | linear | 85.73 | 85.44 | 0.9966 | 0.91 | 0.9858 | 0.998, 0.998, 0.999 |
| Low | gamma (M1 run) | 79.02 | 76.30 | 0.9656 | 3.57 | 0.9497 | 0.976, 0.957, 0.829 |
| Low | linear | 79.00 | 77.27 | 0.9781 | 2.83 | 0.9716 | 0.985, 0.966, 0.842 |
| High | gamma (M1 run) | 78.35 | 75.50 | 0.9637 | 4.67 | 0.9461 | 0.957, 0.956, 0.833 |
| High | linear | 78.44 | 76.80 | 0.9791 | 3.89 | 0.9728 | 0.967, 0.967, 0.846 |

[obs: the Classic gamma row is a fresh run that reproduces the M1 report's Classic row (ratio 0.9846, mean abs 1.51, horizon 0.9668)
to the second decimal, so the later runs are comparable with the M1 ones; analysis by a per-pixel script over the saved PNG pairs]

Reading it:

- **Classic is the pure-retail path on both sides** (no Enhanced steps), so it is the clean comparison. Filtering space explains
  1.2 of the 1.55 percentage points of whole-frame darkness (78 percent), 0.6 of 0.9 mean abs (40 percent), and halves the near-ground
  gap (0.987 to 0.998). What is left (0.34 percent, 1.4 percent at the horizon, growing toward the top of the frame) is the fog shape
  and the driver's own mip generation against ours. [drv]
- **Low and High keep a colour-dependent gap after the filtering fix**: near-ground R and G within 3 percent, B 15 to 17 percent
  low. That is the signature of the hemisphere step, which multiplies the AMBIENT by 1.28 in blue looking up. The predicted acgl2 /
  three ratio for a flat up-facing vertex from the light numbers above is R 1.000, G 0.973, B 0.887; observed at Low (linear) R 0.985,
  G 0.966, B 0.842. Close in R and G, a further 5 percent low in B, which the grade step and the sky-coloured haze would account for
  but which was not isolated. [drv]
- **Texture-filter space is not a tier effect**: it is the same 1.2 point at every tier (Low 1.25, High 1.5 points of whole-frame
  luminance). The remaining 1.6 to 2.1 points at Low and High are the Enhanced steps.

## What this means for "match retail"

- acgl2's default stays as it is: gamma-space bytes, gamma-space box mips, retail's vertex light and per-vertex linear fog.
- three.js is off retail in two measurable ways (linear-light filtering, smoothstep fog) and, at Low and above, deliberately so (the
  Enhanced steps). A pixel twin against three.js at Low or High will therefore never read zero; Classic is the tier whose number
  means something about acgl2's light terms, and there it is 0.3 percent with the filtering matched.
- If the owner wants acgl2 to carry the Enhanced look (hemisphere tint, grade, haze), that is a feature to port, not a bug to fix, and
  it would be measured against three.js at that tier, not against retail.
- Not measured: no retail screenshot of this view exists to compare either path against. The retail claims above come from the
  decompiled client's code, not from pixels.

## Reproduce

```
sim submit --class batch --no-page --budget 30m --account <free simb account> --source worktree:<this checkout> --repo dreamweave-web \
  --label light-classic-linear --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh --scenario a9b4-census-classic --require-acgl2 \
  --frames 6 --span-ms 24000 --settle-ms 8000 --save-every 1 --label light-classic-linear --runs-dir runs-acgl2 --param acgl2filter=linear
```

Drop `--param acgl2filter=linear` for the retail arm. The Classic and Low scenarios are NOT committed (the seed-scenario tests pin the set of
committed scenarios and their tier rows): copy `perf-lab/scenarios/a9b4-census.json` to `a9b4-census-classic.json` / `a9b4-census-low.json`,
change `name`, `preset` and the `tier` rows to the tier's row in `qualityTiers.ts` `TIER_ROWS` (Classic: draw distance 5, degrade distance 25,
bias -0.5; Low: draw distance 8, degrade distance 50, bias 0), and keep the copies out of the commit. `a9b4-census` itself is the High tier.
The exit code 3 ("untrusted") comes from the other switch arms' repeat controls, as in the M1
report; the ACGL2-vs-OFF comparison is report-only.

## What the switch does and does not do

`?acgl2filter=linear` is a measurement mode, not a look. It stores the colour arrays (models and terrain base textures) as
SRGB8_ALPHA8, builds their mip chains in linear light, and re-encodes every colour sample in the fragment shader. Alpha maps stay
RGBA8. The default programs contain none of it (a test pins that the default GLSL has no `acLinearToSRGB`).

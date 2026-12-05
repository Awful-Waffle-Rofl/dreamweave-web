# Sunset - design

Date: 2026-12-05. Status: draft for owner approval. Effect name: `sunset` (Enhanced, Low and up).

## Intent

Every evening (and every morning) in the web client should read as a real sunset: a warm glow on the
sun's side of the sky that deepens as the sun goes down, a soft rose band on the opposite side, clouds
lit from below, and distant land and water that pick up the same colour. The owner's ruling is that
the sunset is painted over the retail sky, coloured only from retail's own dusk data, and that the
rest of the day stays retail.

## What retail ships today (recon, 2026-12-05)

- The day sky is one dome texture all day (blue zenith, pale-yellow horizon), per day group one of
  four domes. At dusk retail only dims it: dome luminosity 100 at noon, 90 at begin 0.84, 66 at
  0.90, 11 at 0.96. No sky object is ever swapped (every `skyObjReplace` has gfxObj 0) and there is
  no sunset glow object in any of the 20 day groups.
- The dusk signals retail does have, per day group, interpolated linearly between keyframes:
  - directional (sun) light colour, warming at 0.84 to 0.90; in 11 of 20 groups it goes pink
    (`#ffb9b4` to `#ff96a0`), in the rest warm yellow or peach;
  - world fog colour, `#5a3c3c` (dusky red-brown) at 0.90 in every group;
  - ambient colour, violet at dusk (`#c864ff` or `#c8b4ff` in most groups).
- The sun disc is a white additive glow whose texture never changes; nothing tints it.
- Consequence today: the dimmed pale-yellow dome horizon does not match the red-brown fog on the
  land, and most evenings show no sunset colour in the sky at all.
- Day length 7620 s; dusk (sun pitch 20 to 1, begin 0.84 to 0.96) lasts about 15 real minutes;
  dawn (0.16 to 0.27) is the mirror.
- Timing (baseline capture series, 2026-12-05, `/home/danie/Documents/dw-web-sunset-baseline/`,
  160 frames on the RTX 4080 SUPER): the client's t is the keyframe `begin` with no offset. The sun
  DISC and the retail LIGHT are separate: the disc sets at about t 0.838 (elevation +4.9 deg at 0.82,
  -0.9 at 0.84, -18 at 0.90; hidden from 0.94), while the light is still 20 deg up at 0.84 and only
  reaches its warm dusk colours and the red fog at 0.90. So retail's colour peak comes 10 to 15
  real minutes after the disc has set, which is also when a real sunset's afterglow peaks.
- What the frames show today: Sunny and Clear never get sunset colour (Clear's sky is violet all
  day); the disc sets as a pale glow; from 0.86 the ground darkens while the sky stays bright; the
  far horizon band is a flat grey-violet that does not match the sky above it. Cloudy and Rainy
  already turn a soft pink at 0.86 to 0.90 (the warm light on their cream dome), the best retail
  dusk.

## Goals

1. A sunset glow on the sky dome, every day group, at dusk and at dawn.
2. Colours derived only from that moment's retail sun, fog and ambient colours, so each day group
   gets its own sunset (pink in the pink-sun groups, gold in the warm-yellow ones).
3. Sky and land agree: the fog colour toward the sun and the dome horizon meet without a seam.
4. Clouds near the sun get warm undersides; the setting sun disc takes the sunset colour.
5. No pops: every part fades in and out continuously with the sun's elevation.
6. Classic pixel-identical; noon and midnight pixel-identical to Low without `sunset`.

## Non-goals

- A physically based sky, new dome textures, or any change to the retail sky outside dusk and dawn.
- Changing retail light, ambient or fog values, or terrain and object lighting. The ground is already
  lit by retail's warm sun colour.
- Night sky, moons, stars (the Veil owns those).
- Client file changes of any kind (standing rule).

## Anti-goals (a failure even if it works)

- A neon or postcard look that clashes with the retail palette.
- Any sunset colour visible at midday, or a glow on the wrong side of the sky.
- A visible seam between a coloured sky and an uncoloured land horizon, or the reverse.
- The sunset tipping the sky over the bloom ceiling, so the whole horizon blooms (Medium and up).

## Approaches considered

- **A. Glow painted over the retail sky in the dome shader (chosen by the owner, 2026-12-05).**
  Retail's dimming and colour changes keep running; a shader term adds a sun-side glow and an
  anti-sun band, coloured from the live retail colours. Haze and water already sample the sky, so
  they inherit it. Cheap, follows the real sun position, every day group.
- B. Baked sunset dome textures cross-faded over dusk. Simpler shader, but no sun-side asymmetry,
  which is most of what reads as a sunset, and it cannot track the sun.
- C. Physically based atmospheric scattering. Most realistic; replaces the retail sky look all day,
  most cost to build and run, against the minimal-deviation rule.

## Design

### Drivers

- **Sun elevation `e`** (degrees): the visible sun disc's elevation, the same direction `sunAim` and
  the cloud scatter already use. After the disc's draw window ends (retail hides the sun object at
  0.94) the elevation keeps following the disc's arc, so the afterglow fades smoothly instead of
  stopping when the object hides.
- **Sun azimuth**: from the same direction.
- **Strength `S(e)`**: 0 for e >= 12 deg, rising smoothly to about 0.7 as the disc touches the
  horizon (t about 0.84), to 1 by about e = -10 deg (t about 0.87, as retail's colours warm), held
  to about e = -18 deg (t 0.90, retail's red-fog keyframe), then fading to 0 by about e = -26 deg
  (t about 0.93, as the dome dims to night). So the glow starts with the sun still visible, carries
  through the set, and peaks in the afterglow where retail's own colours peak. Mirrored for dawn by
  the same function of elevation. Exact breakpoints are tuning constants (owner look pass).
- **Weather factor `W`**: 1 for the Sunny and Clear groups, about 0.35 for Cloudy and Rainy. Their
  cream domes already turn pink at dusk in retail (baseline frames), so they need only a light touch
  toward the sun. My call. Keyed on
  the same day-group name the client already resolves (`skybox.pinDayGroup` accepts Sunny / Clear /
  Cloudy / Rainy); an unmapped group gets 1.
- **No sun arc** (an environs override, Always Daylight, a day group whose sun object is missing):
  `S` is 0. It is reached through the override's own transition, not a separate fade.

### Colours (all from the live retail values, no new palette)

- Colours are read every light tick from the live interpolated retail values, never keyed by `S` or
  stored per group. If the capture series shows the retail colours peaking at a different elevation
  than `S`, the `S` breakpoints move to match them (that is the tuning pass), not the reverse.
- Dawn uses the live dawn values (retail dawn fog is blue-grey `#3c3c50` and the sun gold, not pink),
  so dawn comes out cooler and more golden than dusk. My call: that is the retail asymmetry and it
  reads as real; no per-phase handling.
- **Glow colour** (sun side, at the horizon): the retail directional light colour, saturated and
  pulled toward the retail dusk fog colour as `S` rises, so the lowest band meets the fog.
- **Upper colour** (sun side, higher up): toward the retail ambient colour (violet in most groups).
- **Anti-sun band** (opposite side, low): a faint rose from the glow colour mixed with the ambient,
  at low strength (the "belt" you see opposite a real sunset).
- Brightness is capped so the dome stays under the bloom sky ceiling (luma 2.1, `post/bloom.ts`).

### Dome (the main part)

A fragment term in the retail dome material, after the retail sample, using the view direction:

- a horizontal falloff: strongest within about 60 deg of the sun's azimuth, a soft tail around the
  sky, the anti-sun band opposite;
- a vertical falloff: strongest at the horizon, fading by about 25 to 35 deg up, with the violet
  upper colour in between;
- mixed over the dimmed retail colour, times `S * W`. With `S = 0` the output is the retail pixel
  exactly.

It patches the same dome materials `skydetail` already patches, following that effect's rules: a
per-material uniform object kept in a WeakMap, restore through `forgetPrograms`, an anchor-or-throw
shader patch, and a probe uniform that paints the patched area for gfx-ab.

### Sun disc

The setting disc is tinted toward the glow colour as `S` rises (multiply of the baked sun texture by a
tint uniform), so it reads orange-red at the horizon. Size unchanged.

### Clouds

Gated by both `sunset` and `clouds`. The cloud scatter lobe (`clouds/shader.ts`) is extended while `S > 0`: below its current 11.5 deg
cutoff the lobe stays on, tinted with the glow colour and weighted toward the sun's azimuth, so cloud
undersides near the sun glow warm. Clouds elsewhere take a faint violet from the upper colour. Only
when `clouds` is on (Low and up).

### Fog, haze, water

- Haze (Low and up) already blends the fog colour toward a 16 px sky cube along the view ray. The
  cube renders the frame's own sky layers with their own materials around the camera
  (`haze/probe.ts`, `sky/capture.ts`, `water/skyCapture.ts`), so the patched dome draws into it with
  the same world-space sun direction and the glow arrives with no new code. A test pins that a probe
  render of the patched dome carries the glow. Check: haze's
  luminance cap (1.15x fog luminance) must not wash the hue out; adjust only if the capture shows it.
- Water reflections (Medium and up) render the same sky into their cube, so they reflect it too.
- Classic and Low-without-haze have no sky-matched fog; that is accepted.

### Tiers and switches

- Its own effect flag `sunset` in the effect contract, on from Low, after `skyDetail` in
  `GFX_FEATURES`. Off in Classic (no pipeline at all there).
- Off under an environs override, and in sealed interiors (the sky group is hidden there).

### Verification

- Unit tests: `S(e)` curve, weather factor, colour derivation for all 20 day groups (no NaN, glow
  under the bloom ceiling), shader patch anchors, and the program-cache case (first compile patched,
  off, on) per the fork's `programSim` rule.
- Consumer test: the dome, sun and cloud uniforms actually receive the computed values from the live
  sky state, not only the helper output.
- gfx-ab expect table: `fx:sunset` differs from `fx:none` at dusk toward the sun; identical at noon
  and midnight; Classic identical; a probe variant proves the patched programs reach the frame.
- Cost: under 0.2 ms GPU time at High on the RTX 4080 SUPER, as gfx-ab's own cost rows measure it.
- "Pixel-identical" means output pixels (gfx-ab identical rows), not shader text.
- Owner look pass: before/after captures from the baseline series positions (toward and away from
  the sun, four weather types, dusk and dawn), and a stage check.

## Left to the builder

- Exact falloff shapes and the tuning constants (first pass; the owner's look pass sets the final
  values).
- How elevation is extrapolated past the sun object's draw window.
- Whether the colour helpers live in `skydetail/` or a new `gfx/sunset/` folder (a new folder is the
  default, sharing skydetail's patch helpers).

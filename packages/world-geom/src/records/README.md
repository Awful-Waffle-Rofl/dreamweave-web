# @ac/world-geom records

Three-free per-frame data records that acgl2 consumes. One record per file, imported by deep path, with no barrel, so
cutover tasks never share a file:

```ts
import { ... } from '@ac/world-geom/records/<name>.js';
```

## Invariants

- A record file imports only `@ac/world-geom/math`, `@ac/shared` and `@ac/dat-parser`. Never `three`, never `packages/renderer`.
  Enforced by `tools/check-acgl2-boundary.ts` (second project: `packages/world-geom/tsconfig.records.json`) and
  `tests/verify-world-geom-records-three-free.ts`.
- A record stores what acgl2 consumes, in the renderer's Y-up world frame, as Float64Array or plain numbers, written in
  place, with no per-frame allocation.
- No dual-write: the PR that adds a record deletes the three write and the three read it replaces.

## Records

- `objectRecord.ts` (C1b-1: a held copy has an `ObjectRecord` too, listed on its holder's `held`, with `heldGuid`, `heldLoc` and `heldPlacement`): `ObjectRecordStore` (per-object pose, scale, cell, drawn and fade state, per-part translucency, draw state and script material state (live slots, written by the renderer's part writers through `models/PartRecordLink.ts`), plus the local player's record; part frames local to the root, written for an object a part emitter rides and composed with the root by `partWorldFrameInto`, C5b).
- Static anchors (C3-sc): a DAT static's or scenery's script anchor rides an `ObjectRecord` from a PRIVATE `ObjectRecordStore` (`renderer/src/world/StaticAnchorRecords.ts`; acgl2's object feed never sees it): the root pose and each part's Setup rest frame, written when the streamer places the anchor and kept on it by `sync()`. Emitters follow it through `RecordEmitterFrame`; the streamer's `dropObject` frees it.
- `camera.ts` (C13a): `CameraRecord`, the world camera: position, orientation, lens (field of view, aspect, near, far) and every matrix built from them with `cameraMatrices.ts` (world, view, mirrored projection, its inverse, view-projection, the six frustum planes, acgl2's own row-0-negated `cellCamera` view and f32 projection). Writers: `SceneManager` (lens from the game settings and the viewport; the pose published each frame at main.ts's camera commit through `publishCameraPose`); haze writes `far` itself (`setLens` then `update`). Readers: `dreamweave/acgl2/frameInput.ts`, `shadowHost.ts`, `scene/IndoorView.ts` (`cameraGateView`), `dreamweave/world/doorwayFlood.ts`, `dreamweave/perf/particleCull.ts` (the frustum planes), the pin / nav overlays, and main.ts's projection, direction and listener reads. There is no three camera: the mouse pick unprojects through it (`rayThroughNdcInto`, aimed by `dreamweave/acgl2/pick.ts` `aimPickCaster`).
- `foliage.ts`: the `foliage` Enhanced effect's switch (`on`). Writer: `dreamweave/acgl2/foliageHost.ts`; reader: `dreamweave/acgl2/frameInput.ts` (`FrameInput.foliageA2c`).
- `farShading.ts`: the far-shading switch (`on`: the `farShading` effect is in force; reduced terrain blocks built from now on take the full-resolution normals). Writer: `dreamweave/acgl2/farShadingHost.ts`; reader: `dreamweave/acgl2/frameInput.ts` (`FrameInput.farShading`).
- `haze.ts`: the haze colour tint (`on`: the `haze` effect is in force, so acgl2 keeps its sky probe; `fade` 0..1: how much of the tint applies this frame). Writer: `dreamweave/acgl2/hazeColourHost.ts`; reader: `dreamweave/acgl2/frameInput.ts`.
- `hemi.ts`: the hemisphere ambient tint's switch (`on`: the `hemi` effect is in force and the viewer is not in a sealed interior). Writer: `dreamweave/acgl2/hemiHost.ts`; reader: `dreamweave/acgl2/frameInput.ts` (`FrameInput.hemi`).
- `pixelLight.ts`: the per-pixel lighting switch (`on`: the Ultra tier's `pixelLight` effect is in force). Writer: `dreamweave/acgl2/pixelLightHost.ts`; reader: `dreamweave/acgl2/frameInput.ts` (`FrameInput.pixelLight`).
- `bump.ts`: the bump and specular switch and strength (`on`: the Ultra tier's `bump` effect is in force on top of `pixelLight`; `strength`: the relief multiplier, 1 by default). Writer: `dreamweave/acgl2/bumpHost.ts`; reader: `dreamweave/acgl2/frameInput.ts` (`FrameInput.bump`).
- `foliage.ts`: the foliage wind sway's switch (`on`: the `foliage` effect is in force). Writer: `dreamweave/acgl2/foliageHost.ts`; reader: `dreamweave/acgl2/frameInput.ts` (`FrameInput.sway`).
- `landblockEvents.ts`: `LandblockEvents` (the ordered load / unload log the terrain streamer appends and the acgl2 feed hub drains once per frame, plus the far-terrain LOD scheme in force).
- `skyClouds.ts`: the cloud detail (on, sun strength and direction, noise drift, the noise bytes). Writer: the gfx `clouds` feature; reader: `dreamweave/acgl2/skyCloudAdopter.ts`.
- `horizonRing.ts`: the horizon ring sectors (positions, normals, colours, indices) and whether the ring is shown. Writer: the gfx `horizon` feature; reader: `dreamweave/acgl2/horizonAdopter.ts`.
- `skyVeil.ts`: the `sky` Enhanced effect's state (C4-vl): the Veil night sky (stand-in flag, REF-to-world matrix, dome opacity, star splat scale, the baked cube and star catalog with a data version, the constant sphere) and clear nights' `cloudScale`. Written by `gfx/sky` (`index.ts`, `clearNights.ts`), read by `dreamweave/acgl2/skyVeilAdopter.ts`.
- `skyGradient.ts`: the sky gradient sphere's state (C4-gd): `on` (false in a sealed interior), the centre on the camera and the two linear RGB colours, plus the constant sphere (`gradientSphere`: THREE.SphereGeometry(500, 32, 16) vertex for vertex). Writer: `SkyboxRenderer` (light tick and camera follow); reader: `dreamweave/acgl2/skyGradientAdopter.ts`.
- `skyLight.ts`: the sky light record, fog half (C4-fg): `on` (false with the DisableDistanceFog option or in Map View), the raw display-encoded fog `color`, `near` and `far`. The lights half joins it in C4-lt. Writers: `SkyboxRenderer` (fog tick, device-default fog) and `SceneManager` (`on`); readers: `dreamweave/acgl2/frameInput.ts` (the Frame fog) and `dreamweave/acgl2/frame.ts` (the clear colour).
- `grade.ts`: the colour grade (E3) and HDR light ceiling (E5) state: `on` (the `grade` effect is in force) and `hdrCeiling` (1.3 while on and outdoors, else 1). Writer: the gfx `grade` feature (`dreamweave/acgl2/gradeHost.ts`); readers: `dreamweave/acgl2/frameInput.ts` (the ceiling) and `dreamweave/acgl2/install.ts` (the switch onto `acgl2.post.grade`).
- `skyDetail.ts`: the `skydetail` Enhanced effect's state (C4-sd): `on`, `domeOn` (the day dome's B-spline sampling and dither), the moons' GfxObj ids and their scale, and the finished disc bakes (RGBA8, keyed by `bakeId`). Writer: the gfx `skydetail` feature (`dreamweave/gfx/skydetail`); reader: `dreamweave/acgl2/skyDetailAdopter.ts`.
- `contactShadow.ts` (V3): the contact-shadow list, `ContactShadowRecord` (`active`, `count`, and up to 64 instances of 10 floats each: centre, two ellipse semi-axes, alpha), the height fade and the opacity constants. Writer: the gfx `contactShadows` feature (`dreamweave/acgl2/contactShadowHost.ts`); reader: `FrameInputBuilder`, which hands it to `Acgl2` only while `active`.
- `water.ts`: the Enhanced water state (E11): the active `level` (0 off, 1 Low; 2 and 3 are E12 and E13's), the water clock, the streamed terrain radius that sizes acgl2's field, and the sky horizon and zenith colours; `waterLevelOf` is the old build's level rule. Writer: the gfx `water` hook (`dreamweave/acgl2/waterHost.ts`); reader: `dreamweave/acgl2/frameInput.ts` (`FrameInput.water`, only while `level` is above 0).

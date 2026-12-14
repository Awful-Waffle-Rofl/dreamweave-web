/**
 * The sky light record: the distance fog (C4-fg) and the lights (C4-lt) acgl2 shades the world with.
 *
 * `SkyboxRenderer` writes `color`, `near` and `far` with its fog tick (and the device-default fog a sealed login starts from); `SceneManager` writes `on` (the DisableDistanceFog option
 * and Map View's SmartBox::DisableFogging switch the fog off without losing the values); acgl2's frame input (dreamweave/acgl2/frameInput.ts) and the frame's clear colour
 * (dreamweave/acgl2/frame.ts) read it. Three-free: no THREE type, no renderer import. There is no three fog object any more.
 *
 * The LIGHTS half (`SkyLightsRecord`) is the sun, the ambient, the object ambient scale and the viewer light. `SkyboxRenderer`'s light tick is the one writer of the sun, ambient and object ambient scale
 * (and of the sealed-interior and no-DAT arms); the sun-aim frame hook (dreamweave/gfx/shadows/sunAim.ts) swaps `sunDir` for the aimed direction around the world draw and puts it back, the
 * way it swapped the three light's position; main.ts's frame writes the viewer light's pose and `GameUI`'s brightness callback its level. acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) and the cell feed's viewer light (dreamweave/acgl2/install.ts) read it; the gfx world env hands it to the shadow, sun-aim and cloud code. There are no three light
 * objects any more. Colours are RETAIL's raw gamma-space values in 0..1 (the DAT bytes / 255, nothing converts them), the intensity is kept apart from the colour (the shadow strength reads the
 * level alone) and the frame input multiplies them. Directions and positions are in the renderer's Y-up world frame (the AC z axis is up).
 *
 * `color` is RETAIL's raw display-encoded value in 0..1 (the DAT bytes / 255), the form acgl2's Frame block wants; nothing converts it again. `near` and `far` are metres: retail's
 * D3DFOG_LINEAR range fog runs over the eye distance between them (acgl2's shaders own the curve). Written in place: a frame allocates nothing.
 */

export interface SkyFogRecord {
  /** Distance fog is drawn this frame. False with the DisableDistanceFog option or in Map View; `color`, `near` and `far` keep ticking meanwhile, so the fog returns at its current value. */
  on: boolean;
  /** Fog colour, raw display-encoded RGB in 0..1. */
  readonly color: Float64Array;
  near: number;
  far: number;
}

export function createSkyFogRecord(): SkyFogRecord {
  return { on: false, color: new Float64Array(3), near: 0, far: 0 };
}

/** The shared record the sky renderer and the scene manager write and acgl2's frame reads. */
export const skyFog: SkyFogRecord = createSkyFogRecord();

/** Set the colour from a 0xRRGGBB integer (the bytes as the display shows them). */
export function setFogColorHex(rec: SkyFogRecord, hex: number): void {
  rec.color[0] = ((hex >> 16) & 0xff) / 255;
  rec.color[1] = ((hex >> 8) & 0xff) / 255;
  rec.color[2] = (hex & 0xff) / 255;
}

// ---- the lights half (C4-lt) ----------------------------------------------------------------------------------------------------------------------

/** What `SkyboxRenderer` and main.ts write each frame and acgl2 shades with. Every array is written in place: a frame allocates nothing. */
export interface SkyLightsRecord {
  /** Unit vector from the surface toward the sun (the light's travel is its negation), Y-up world frame. Never zero. */
  readonly sunDir: Float64Array;
  /** The sun's colour, raw rgb in 0..1, WITHOUT its intensity (1999's colour rule makes it white). */
  readonly sunColor: Float64Array;
  /** The sun's level (the DAT dir_bright), the intensity verbatim: retail's light sum has no 1/PI. The shadow strength reads it alone. */
  sunIntensity: number;
  /** The LANDSCAPE ambient colour, raw rgb in 0..1, without its level. */
  readonly ambientColor: Float64Array;
  /** The landscape ambient level (ambient_level, floored). */
  ambientIntensity: number;
  /** `SetWorldAmbientLight`'s factor for objects: (ambient_level + 0.2 * dir_bright) / ambient_level; 1 in a sealed interior (the dungeon ambient has no object factor). Landscape stays at 1. */
  objectAmbientScale: number;
  /** The viewer light (retail `SmartBox::viewer_light`) is in the player's cell this frame. False outdoors: it never reaches the landscape. */
  viewerOn: boolean;
  /** The viewer light: x, y, z (world), r, g, b, intensity, falloff (the DAT-style falloff in metres; acgl2 applies retail's 1.5 range adjust). */
  readonly viewer: Float64Array;
}

/** Put the sun, the ambient and the object scale at the state a SkyboxRenderer starts in before its first tick (a mid-high white sun, a dim grey ambient). The viewer light is left alone (main.ts owns it). */
export function resetSkyLightsToStart(rec: SkyLightsRecord): void {
  const n = Math.sqrt(100 * 100 + 200 * 200 + 100 * 100);
  rec.sunDir[0] = 100 / n; rec.sunDir[1] = 200 / n; rec.sunDir[2] = 100 / n;
  rec.sunColor[0] = 1; rec.sunColor[1] = 1; rec.sunColor[2] = 1;
  rec.sunIntensity = 0.8;
  // three's Color(0x404040) under its default colour management (sRGB to linear): the value the frame read before the first tick.
  const grey = 0.05126946;
  rec.ambientColor[0] = grey; rec.ambientColor[1] = grey; rec.ambientColor[2] = grey;
  rec.ambientIntensity = 0.5;
  rec.objectAmbientScale = 1;
}

/** A fresh record: the start state above and the viewer light at retail's defaults (SmartBox.ViewerLightIntensity 0.5 * 4.5 = 2.25, Falloff 10, white; effects/ViewerLight.ts), off until main.ts says the player is in a cell. */
export function createSkyLightsRecord(): SkyLightsRecord {
  const rec: SkyLightsRecord = {
    sunDir: new Float64Array(3), sunColor: new Float64Array(3), sunIntensity: 0, ambientColor: new Float64Array(3), ambientIntensity: 0, objectAmbientScale: 1,
    viewerOn: false, viewer: new Float64Array([0, 0, 0, 1, 1, 1, 2.25, 10]),
  };
  resetSkyLightsToStart(rec);
  return rec;
}

/** The shared record the sky renderer and the scene manager write and acgl2's frame reads. */
export const skyFog: SkyFogRecord = createSkyFogRecord();

/** Set the colour from a 0xRRGGBB integer (the bytes as the display shows them). */
export function setFogColorHex(rec: SkyFogRecord, hex: number): void {
  rec.color[0] = ((hex >> 16) & 0xff) / 255;
  rec.color[1] = ((hex >> 8) & 0xff) / 255;
  rec.color[2] = (hex & 0xff) / 255;
}

// ---- the lights half (C4-lt) ----------------------------------------------------------------------------------------------------------------------

/** What `SkyboxRenderer` and main.ts write each frame and acgl2 shades with. Every array is written in place: a frame allocates nothing. */
export interface SkyLightsRecord {
  /** Unit vector from the surface toward the sun (the light's travel is its negation), Y-up world frame. Never zero. */
  readonly sunDir: Float64Array;
  /** The sun's colour, raw rgb in 0..1, WITHOUT its intensity (1999's colour rule makes it white). */
  readonly sunColor: Float64Array;
  /** The sun's level (the DAT dir_bright), the intensity verbatim: retail's light sum has no 1/PI. The shadow strength reads it alone. */
  sunIntensity: number;
  /** The LANDSCAPE ambient colour, raw rgb in 0..1, without its level. */
  readonly ambientColor: Float64Array;
  /** The landscape ambient level (ambient_level, floored). */
  ambientIntensity: number;
  /** `SetWorldAmbientLight`'s factor for objects: (ambient_level + 0.2 * dir_bright) / ambient_level; 1 in a sealed interior (the dungeon ambient has no object factor). Landscape stays at 1. */
  objectAmbientScale: number;
  /** The viewer light (retail `SmartBox::viewer_light`) is in the player's cell this frame. False outdoors: it never reaches the landscape. */
  viewerOn: boolean;
  /** The viewer light: x, y, z (world), r, g, b, intensity, falloff (the DAT-style falloff in metres; acgl2 applies retail's 1.5 range adjust). */
  readonly viewer: Float64Array;
}

/** A fresh record at the state a SkyboxRenderer starts in before its first tick (a mid-high white sun, a dim grey ambient) and the retail viewer light off. */
export function createSkyLightsRecord(): SkyLightsRecord {
  const sunDir = new Float64Array(3);
  const n = Math.sqrt(100 * 100 + 200 * 200 + 100 * 100);
  sunDir[0] = 100 / n; sunDir[1] = 200 / n; sunDir[2] = 100 / n;
  const sunColor = new Float64Array([1, 1, 1]);
  // three's Color(0x404040) under its default colour management (sRGB to linear): the value the frame read before the first tick.
  const grey = 0.05126946;
  const ambientColor = new Float64Array([grey, grey, grey]);
  // The viewer light at retail's defaults (SmartBox.ViewerLightIntensity 0.5 * 4.5 = 2.25, Falloff 10, white; effects/ViewerLight.ts), off until main.ts says the player is in a cell.
  const viewer = new Float64Array([0, 0, 0, 1, 1, 1, 2.25, 10]);
  return { sunDir, sunColor, sunIntensity: 0.8, ambientColor, ambientIntensity: 0.5, objectAmbientScale: 1, viewerOn: false, viewer };
}

/** The shared record the sky renderer and main.ts write and acgl2's frame reads. */
export const skyLights: SkyLightsRecord = createSkyLightsRecord();

/** Write the sun direction from any vector, normalised; a zero vector gives straight up (what the frame input always did). */
export function setSunDir(rec: SkyLightsRecord, x: number, y: number, z: number): void {
  const len = Math.sqrt(x * x + y * y + z * z);
  const d = rec.sunDir;
  if (len > 0) { d[0] = x / len; d[1] = y / len; d[2] = z / len; } else { d[0] = 0; d[1] = 1; d[2] = 0; }
}

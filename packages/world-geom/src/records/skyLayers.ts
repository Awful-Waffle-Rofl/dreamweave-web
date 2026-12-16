/**
 * The sky layer record (C4-sk layers 2 and 3): the retail sky objects that are neither a disc (`records/skyDisc.ts`) nor a Setup script carrier nor weather, as the host's sky readers see them: the
 * cloud layers, the base sky box and the static overlay (the star dome). `SkyboxRenderer` is the one writer: it builds the entries when it builds a day group's sky objects (from the DAT, through
 * `ModelRenderer.skyLayer`, no three mesh, pivot or material) and writes each layer's `shown` and `opacity` with the sky's timeline (the retail draw state: GameSky::UseTime's replace rows through
 * `SkyObjectsFrame`). The Enhanced readers (`dreamweave/gfx/clouds`, `sky` and `clearNights`, `skydetail`) read this record, not a three group. acgl2 draws every layer itself (`SkyPass`);
 * nothing here is drawn. Three-free: no THREE type, no renderer import.
 *
 * A layer is one sky object's GfxObj. Its `parts` are the DAT surfaces the GfxObj draws with, in order of first use, each with the two facts a reader asks of a surface material: whether the
 * surface asks for a texture (the retail material has a map) and whether it blends additively (a DAT additive surface, never fogged). `fogOverride` is the server's EnvironChange override
 * flag the sky draws with (GameSky::Draw @ 00506ff0: SetFFFogEnable(LScape::m_override_enabled)); a part is fogged exactly while it is set and the part is not additive
 * (D3DPolyRender::SetSurface @ 0059c4d0 keeps fog off for an Additive surface).
 *
 * `epoch` steps whenever the layers are rebuilt (a day group change, a rebuild, a dispose), so a reader that caches by the record can tell. `present` is whether a sky was built at all (the
 * day group has sky objects), the distinction between "no sky yet" and "a sky with no such layer".
 */

/** One DAT surface a layer draws with. */
export interface SkyLayerPart {
  readonly surfaceId: number;
  /** The surface asks for a texture: the retail material has a map. */
  readonly mapped: boolean;
  /** A DAT additive surface (blend SRC_ALPHA / ONE): never fogged. */
  readonly additive: boolean;
}

export interface SkyLayer {
  /** The object's index in the day group's sky objects. */
  readonly index: number;
  readonly gfxId: number;
  /** A cloud layer: the object scrolls its texture and is not weather (SkyObject.texVelocity != 0, properties & 0x4 == 0). */
  readonly cloud: boolean;
  /** The base sky box: the object a SkyObjectReplace row marks transparent = -1 (always drawn, opaque). */
  readonly base: boolean;
  /** The static overlay (the star dome): no arc, no scroll, not weather, not the base. Its opacity is the replace column's translucency. */
  readonly dome: boolean;
  readonly parts: readonly SkyLayerPart[];
  /** Drawn this frame: not hidden by the draw state, its translucency below 1 (or the base), inside its arc window. True until the first frame is evaluated. */
  shown: boolean;
  /** 1 - the last SetTranslucency (1 for the base sky, which never takes one). */
  opacity: number;
}

export interface SkyLayersRecord {
  /** The layers of the sky in force, in sky-object index order. Replaced (not edited) when the sky is rebuilt. */
  layers: readonly SkyLayer[];
  /** A sky was built (the day group has sky objects). */
  present: boolean;
  /** The sky is drawn at all: false in a sealed interior (the viewer is not under the sky). */
  visible: boolean;
  /** The day group has a weather object (a properties & 0x4 pivot or Setup carrier): the retail night cover stays under weather. */
  weather: boolean;
  /** The server's EnvironChange fog override is on (SkyboxRenderer.isFogOverrideActive). */
  fogOverride: boolean;
  epoch: number;
}

export function createSkyLayersRecord(): SkyLayersRecord {
  return { layers: [], present: false, visible: true, weather: false, fogOverride: false, epoch: 0 };
}

/** The shared record the sky renderer writes and the sky readers read. */
export const skyLayers: SkyLayersRecord = createSkyLayersRecord();

/** Replace the record's layers (a sky rebuild); `[]` and `present` false clear. `weather`: the new sky has a weather object. */
export function setSkyLayers(r: SkyLayersRecord, layers: readonly SkyLayer[], present: boolean, weather = false): void {
  r.layers = layers;
  r.present = present;
  r.weather = weather;
  r.epoch++;
}

/** The first layer of a kind with a GfxObj in `gfxIds` (the star dome the Veil replaces), or null. */
export function findSkyDomeLayer(r: SkyLayersRecord, gfxIds: readonly number[]): SkyLayer | null {
  const ls = r.layers;
  for (let i = 0; i < ls.length; i++) if (ls[i].dome && gfxIds.includes(ls[i].gfxId)) return ls[i];
  return null;
}

/** Whether a part draws fogged under the record's fog override: the override is on and the surface is not DAT additive. */
export function skyLayerPartFogged(r: SkyLayersRecord, part: SkyLayerPart): boolean {
  return r.fogOverride && !part.additive;
}

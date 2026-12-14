/**
 * DEBT.main-ts-extractions — the world services GameUI drives, injected by
 * main.ts (GameUI.setUIHost) instead of reached back through the
 * `window.__ac` debug bridge. `window.__ac` still exists for live probes;
 * GameUI just no longer depends on it.
 *
 * Before main.ts installs the host (pre-world, and in the DOM test harness)
 * GameUI has none and every consumer is the same no-op it was when
 * `window.__ac` was absent: the offscreen previews leave their canvases
 * blank and the Config-tab setters do nothing (main.ts reads the persisted
 * prefs itself before the world is built).
 */
import type * as THREE from 'three';
import type { AppearanceManager } from '../models/AppearanceManager.js';
import type { CharacterModelBuilder } from '../models/CharacterModelBuilder.js';
import type { Acgl2CreatureViews } from '../dreamweave/acgl2/creatureViews.js';
import type { Acgl2PortalTunnel } from '../dreamweave/acgl2/portalTunnelHost.js';
import type { ExamineFigureSource } from './ExamineCreatureView.js';
import type { FeedAppearance, FeedDesc } from '../dreamweave/acgl2/objectFeed.js';

/** The camera-controller fields the Config tab's camera / mouse-look rows write (VISUAL3.69, CORE.17.h.g). */
export interface UIHostCameraConfig {
  lookSpeed: number;
  mouseLookSensitivity?: number;
  invertMouseLookY?: boolean;
  setStiffness?: (s: number) => void;
  adjustmentSpeed?: number;
  alignToSlope?: boolean;
}

/** The local player's figure as the paperdoll's acgl2 view takes it (A4.8c.3): what the model shows now. Read at every draw, so the host hands back the same object while nothing changed. */
export interface PaperdollFigureSource {
  setupId: number;
  objScale: number;
  /** The ObjDesc the model shows (part changes; the same object until the look changes). */
  desc: FeedDesc;
  /** `ServerObjectManager.appearanceOf(desc)`: the palette and texture changes (null: the model's own surfaces). */
  appearance: FeedAppearance | null;
}

export interface UIHost {
  /** The shared WebGL renderer the examine / chargen / paperdoll previews render offscreen with. */
  readonly renderer?: THREE.WebGLRenderer | null;
  /** Builds the chargen preview character (CORE.17.k.b.b.a.e). */
  readonly characterModelBuilder?: CharacterModelBuilder | null;
  /**
   * UX.chargen-preview-no-placeholder — streamed DATs: make these portal files
   * of the set the character builder reads (and their closures: parts,
   * textures, palettes) resident. 'background' warms the chargen / barber
   * choices; 'critical' fetches what a held preview build missed. Absent with
   * whole DATs (nothing to fetch).
   */
  prefetchPortalFiles?(ids: readonly number[], priority: 'critical' | 'background'): Promise<void>;
  /** Resolves chargen palette-set swatches + the shade disk (VISUAL.156). */
  readonly appearanceManager?: AppearanceManager | null;
  /**
   * The CreatureMode views drawn by acgl2 (A4.8c.2; any build, `?acgl2=1`; knobs diagnostics-only): a view's `open(kind)` is null, and its `draw(canvas)` false, whenever the
   * caller should draw with three.js as it always did. The paperdoll draws through it (A4.8c.3); examine, chargen and barber do not yet (A4.8c.4 and 5).
   */
  readonly creatureViews?: Acgl2CreatureViews | null;
  /** The portal tunnel acgl2 draws on its canvas (C9): GameUI opens it and feeds its view; null while acgl2 is not installed (no tunnel). */
  readonly portalTunnel?: Acgl2PortalTunnel | null;
  /** The examine portrait's figure for `guid` (A4.8c.4): its Setup, ObjDesc, dress, translucencyOriginal and part frames; null for an object with no ServerObject (the local player). */
  examineFigureOf?(guid: number): ExamineFigureSource | null;
  /** The local player's figure for the paperdoll's acgl2 view (the player has no ServerObject: its setup, scale and drawn look come from the model). Null before the model is built. */
  paperdollFigure?(): PaperdollFigureSource | null;
  /** The player's live model, cloned into the paperdoll (CORE.17.m). */
  readonly playerModel?: THREE.Group | null;
  /** The live camera controller the Config camera rows write (VISUAL3.69). */
  readonly cameraController?: UIHostCameraConfig | null;
  /** Retail m_fGameFOV → the main camera (VISUAL.72 / CORE.18.b). */
  setGameFov?(deg: number): void;
  /** The m_fGameFOV preference currently applied (degrees) — portal space's
   *  CreatureMode viewport uses it too (UseSmartboxFOV). */
  readonly gameFov?: number;
  /** SmartBox::SetOverrideFovDistance as a ratio g / v (null = the game's own
   *  projection): the world zoom of the teleport fades (PortalSpaceModel.ts). */
  setViewDistanceRatio?(ratio: number | null): void;
  /** The world canvas holds a presented frame (SceneManager.worldFramePresented): false at login, before the world's first draw. */
  worldFramePresented?(): boolean;
  /** The world's GPU warm is still slicing its compiles: the tunnel's CONTINUE holds, up to retail's 5 s (TeleportAnimation.update). */
  portalTunnelHold?(): boolean;
  /** Render.DegradeDistance / AdaptiveDegrade / bias (CORE.17.h.g.c.c). */
  setDegradePrefs?(prefs: Record<string, unknown>): boolean;
  /** Render.BuildingDetailTextures (CORE.17.h.g.c.b). */
  setDetailTexturing?(on: boolean): boolean;
  /** The 1999 Performance panel's "Detail Texture: Landscape" (webac#23; EraWorldRules.landscapeDetailTextures). */
  setLandscapeDetailTexturing?(on: boolean): boolean;
  /** Whether the loaded region's landscape detail texture can be offered (DetailTexturing.landscapeAvailable; webac#23). */
  landscapeDetailAvailable?(): boolean;
  /** Render.TextureFiltering / *TextureDetail (CORE.17.h.g.c). */
  setTexturePrefs?(prefs: Record<string, unknown>): boolean;
  /** Render.LandscapeDrawDistance in landblocks (CORE.17.h.g.a). */
  setLandscapeDrawDistance?(blocks: number): boolean;
  /** DreamWeave Enhanced Graphics: the far-terrain detail row's stored value (0 Retail / 1 Medium / 2 High). main.ts keeps Classic on retail. */
  setFarTerrainDetail?(setting: unknown): boolean;
  /**
   * PERF.paperdoll-equip-relink - hold, for the session, every program in the renderer's live list
   * (renderer.info.programs) not yet retained (SceneManager.programRetention.retainNew, scene/ProgramRetention.ts).
   * An offscreen view calls it right after its draw and before it disposes its material copies: otherwise the
   * copies' programs (the view's own light rig gives them keys no world material shares) are destroyed with them
   * and relinked on the next draw.
   */
  retainPrograms?(): void;
}

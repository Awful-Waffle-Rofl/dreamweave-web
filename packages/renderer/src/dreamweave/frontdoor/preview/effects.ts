/**
 * DreamWeave front door preview: the figure's Setup DefaultScript. The world
 * plays it on every object (CPhysicsObj::InitDefaults @ 005139d0 ->
 * play_script_internal; the local player through LocalPlayerDefaults, others
 * through ServerObjectManager.onObjectCreated). Some heritage bodies are drawn
 * by it: the Umbraen Setups 0x0200196F / 0x02001970 have invisible leg parts
 * (0x010001EC) and their DefaultScript 0x33001256 hangs emitters on the pelvis
 * (0x320009D0, the smoke the body trails off into) and the head (0x320009CE /
 * 0x320009CF, the eyes). Without it the doll ended at the waist.
 *
 * The same PhysicsScriptPlayer and SpellEffects the world uses, over the
 * preview's own resident DAT (the chargen set carries the script, its
 * emitters and their sprites: ChargenPrefetch roots the Setup, DatClosure
 * walks Setup DefaultScript -> 0x33 -> 0x32 -> HW GfxObj). Sound hooks are
 * silent: the front door has no audio.
 */
import type * as THREE from 'three';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { PhysicsScript } from '@ac/dat-parser/file-types/PhysicsScript.js';
import { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import { SpellEffects } from '../../../effects/SpellEffects.js';
import { PhysicsScriptPlayer } from '../../../effects/PhysicsScriptPlayer.js';
import { resolveEmitterSprite } from '../../../effects/EmitterSprite.js';
import { playCreationDefaultScript } from '../../../effects/PlayScriptResolve.js';
import type { SoundPlayer } from '../../../audio/SoundPlayer.js';
import type { TextureManager } from '../../../models/TextureManager.js';

/** What the kit drives: start a figure's default script, advance it, stop it. */
export interface PreviewEffects {
  /** Play Setup `setupId`'s DefaultScript on `figure` (no script: nothing). True when one started. */
  attach(figure: THREE.Object3D, setupId: number): boolean;
  /** Stop and remove everything `figure`'s scripts made. */
  detach(figure: THREE.Object3D): void;
  /** Advance by `dt` seconds. True while anything is live (the view must keep drawing). */
  update(dt: number): boolean;
  dispose(): void;
}

/** The DAT reads the effects make: the preview's resident store. */
export interface PreviewEffectsSources {
  db: Pick<DatDatabase, 'getFileData'>;
  textures: Pick<TextureManager, 'getTexture'>;
  /** A Setup's DefaultScript DID (0 / undefined: none). */
  setupDefaultScript(setupId: number): number | undefined;
}

/** No audio in the front door: SoundTable / Sound hooks play nothing. */
const SILENT = { playPositionalSound: () => undefined, effectsVolume: 0 } as unknown as SoundPlayer;

export function createPreviewEffects(scene: THREE.Scene, src: PreviewEffectsSources): PreviewEffects {
  const spellEffects = new SpellEffects(scene);
  const read = <T>(id: number, parse: (r: DatReader) => T): T | null => {
    const data = src.db.getFileData(id);
    if (!data) return null;
    try { return parse(new DatReader(data)); } catch { return null; }
  };
  const loadScript = (id: number): PhysicsScript | null => read(id, (r) => PhysicsScript.read(r));
  const player = new PhysicsScriptPlayer({
    spellEffects,
    soundPlayer: SILENT,
    loadEmitterInfo: (id) => read(id, (r) => new ParticleEmitterInfo(r)),
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    loadScript,
    // resolveEmitterSprite caches per DAT + texture source + HW GfxObj itself.
    resolveEmitterSprite: (info) => resolveEmitterSprite(info, src.db, src.textures),
  });
  let disposed = false;
  return {
    attach(figure, setupId) {
      if (disposed) return false;
      // The world's own InitDefaults step (LocalPlayerObject initSetupDefaults).
      return playCreationDefaultScript(figure, src.setupDefaultScript(setupId), loadScript, (script, a) => player.play(script, a)) !== undefined;
    },
    detach(figure) {
      player.stopForAnchor(figure);
    },
    update(dt) {
      if (disposed) return false;
      player.update(dt);
      spellEffects.update(dt);
      return spellEffects.activeCount > 0 || player.countActive(() => true) > 0;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      spellEffects.dispose();
    },
  };
}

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
 * Three-free: the script's hooks run here (the PhysicsScript's own timing) and the
 * emitters are acgl2's, started on the view's figure (`CreatureView.startEmitter`:
 * a viewport object's emitters belong to the viewport's particle layer). Only the
 * hooks a doll can show run: CreateParticle (and the blocking form), StopParticle,
 * DestroyParticle and CallPES (the nested script, after its RollDice(0, pause)); the
 * rest (sounds, scale, light, omega ...) change nothing the front door draws. The
 * chargen set carries the script, its emitters and their sprites (ChargenPrefetch
 * roots the Setup, DatClosure walks Setup DefaultScript -> 0x33 -> 0x32 -> HW GfxObj).
 * Sound hooks are silent: the front door has no audio.
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { PhysicsScript } from '@ac/dat-parser/file-types/PhysicsScript.js';
import { AnimationHookType, type CallPESHookData, type CreateParticleHookData, type DestroyParticleHookData, type StopParticleHookData } from '@ac/dat-parser/file-types/AnimationHook.js';
import type { CreatureView } from '../../acgl2/creatureViews.js';

/** The slice of a creature view the effects drive. */
export type EffectsView = Pick<CreatureView, 'startEmitter' | 'stopEmitter' | 'destroyEmitter' | 'emitterLive'>;

/** What the kit drives: start a figure's default script, advance it, stop it. */
export interface PreviewEffects {
  /** Play Setup `setupId`'s DefaultScript on the view's figure (no script: nothing). True when one started. */
  attach(view: EffectsView, setupId: number): boolean;
  /** Stop and remove everything the figure's scripts made. */
  detach(): void;
  /** The emitters the scripts started on the current figure, in order (the last 64): a probe's and a test's view of what the doll was given to draw. */
  started(): readonly EmitterStart[];
  /** Advance by `dt` seconds. True while anything is live (the view must keep drawing and stepping its particles). */
  update(dt: number): boolean;
  dispose(): void;
}

/** One CreateParticle the runner turned into a started emitter. */
export interface EmitterStart { emitterInfoId: number; part: number; offset: { x: number; y: number; z: number } | null; handle: number }

/** The DAT reads the effects make: the preview's resident store. */
export interface PreviewEffectsSources {
  db: Pick<DatDatabase, 'getFileData'>;
  /** A Setup's DefaultScript DID (0 / undefined: none). */
  setupDefaultScript(setupId: number): number | undefined;
  /** Random::RollDice(0, max) for a CallPES pause (default uniform; tests inject). */
  rollDice?: (max: number) => number;
}

/** F_EPSILON (globals.tsv): a pause shorter than this plays the nested script at once. */
const F_EPSILON = 0.0002;
/** The most hooks one pass fires: a self-calling script with no pause must not spin (retail's loop is per frame). */
const MAX_HOOKS_PER_PASS = 512;
/** CreateParticleHook part_index meaning "the object itself" (0xFFFFFFFF). */
const WHOLE_OBJECT = 0xffffffff;

interface Run { script: PhysicsScript; start: number; idx: number }

export function createPreviewEffects(src: PreviewEffectsSources): PreviewEffects {
  const loadScript = (id: number): PhysicsScript | null => {
    const data = src.db.getFileData(id);
    if (!data) return null;
    try { return PhysicsScript.read(new DatReader(data)); } catch { return null; }
  };
  const roll = src.rollDice ?? ((max: number) => Math.random() * max);
  let view: EffectsView | null = null;
  let clock = 0;
  let runs: Run[] = [];
  /** emitter_id -> acgl2 handle (a non-zero id replaces the emitter holding it). */
  const byId = new Map<number, number>();
  /** Emitters with no id (never addressed again): live until they finish. */
  const anonymous: number[] = [];
  const startedLog: EmitterStart[] = [];
  let budget = MAX_HOOKS_PER_PASS;
  let disposed = false;

  const destroyId = (id: number): void => {
    const h = byId.get(id);
    if (h === undefined) return;
    byId.delete(id);
    view?.destroyEmitter(h);
  };

  const fire = (hook: NonNullable<PhysicsScript['steps'][number]['hook']>): void => {
    if (!view) return;
    switch (hook.hookType) {
      case AnimationHookType.CreateParticle:
      case AnimationHookType.CreateBlockingParticle: {
        const d = hook as CreateParticleHookData;
        const id = (d.emitterId ?? 0) >>> 0;
        if (id !== 0) destroyId(id);
        const part = (d.partIndex >>> 0) === WHOLE_OBJECT ? -1 : d.partIndex;
        const o = d.offset?.origin;
        const offset = o ? { x: o.x, y: o.y, z: o.z } : null;
        const h = view.startEmitter(d.emitterInfoId >>> 0, part, offset);
        if (h > 0) { startedLog.push({ emitterInfoId: d.emitterInfoId >>> 0, part, offset, handle: h }); if (startedLog.length > 64) startedLog.shift(); }
        if (h > 0) { if (id !== 0) byId.set(id, h); else anonymous.push(h); }
        break;
      }
      case AnimationHookType.StopParticle: {
        const h = byId.get((hook as StopParticleHookData).emitterId >>> 0);
        if (h !== undefined) view.stopEmitter(h);
        break;
      }
      case AnimationHookType.DestroyParticle:
        destroyId((hook as DestroyParticleHookData).emitterId >>> 0);
        break;
      case AnimationHookType.CallPES: {
        const d = hook as CallPESHookData;
        const nested = loadScript(d.pes);
        if (!nested) break;
        // CallPESHook::Execute: the nested script plays after RollDice(0, pause); a pause under F_EPSILON plays it now.
        const wait = d.pause >= F_EPSILON ? roll(d.pause) : 0;
        runs.push({ script: nested, start: clock + wait, idx: 0 });
        break;
      }
      default: break;
    }
  };

  /** Fire every hook that is due at the clock, the scripts a hook just queued included. Iterative, never recursive. */
  const pump = (): void => {
    budget = MAX_HOOKS_PER_PASS;
    for (let i = 0; i < runs.length && budget > 0; i++) {
      const r = runs[i];
      const steps = r.script.steps;
      while (r.idx < steps.length && r.start + steps[r.idx].startTime <= clock && budget > 0) {
        const s = steps[r.idx++];
        budget--;
        if (s.hook) fire(s.hook);
      }
    }
    runs = runs.filter((r) => r.idx < r.script.steps.length);
  };

  return {
    attach(v, setupId) {
      if (disposed) return false;
      const id = src.setupDefaultScript(setupId);
      if (!id) return false;
      const script = loadScript(id);
      if (!script) return false;
      view = v;
      clock = 0;
      startedLog.length = 0;
      // Hooks fire in the script's own order (startTime, then stored order): the data is sorted already, but a stable sort costs nothing.
      const sorted = new PhysicsScript();
      sorted.id = script.id;
      sorted.steps = script.steps.map((s, i) => ({ s, i })).sort((a, b) => a.s.startTime - b.s.startTime || a.i - b.i).map((x) => x.s);
      runs = [{ script: sorted, start: 0, idx: 0 }];
      pump(); // the time-zero hooks run at once: its emitters are live when this returns
      return true;
    },
    detach() {
      runs = [];
      byId.clear();
      anonymous.length = 0;
      view = null; // the view's own figure drop destroys its emitters
    },
    started: () => startedLog,
    update(dt) {
      if (disposed || !view) return false;
      if (dt > 0) { clock += dt; pump(); }
      let live = runs.length > 0;
      for (const h of byId.values()) if (view.emitterLive(h)) { live = true; break; }
      if (!live) for (let i = anonymous.length - 1; i >= 0; i--) { if (view.emitterLive(anonymous[i])) { live = true; break; } }
      return live;
    },
    dispose() {
      disposed = true;
      runs = [];
      byId.clear();
      anonymous.length = 0;
      view = null;
    },
  };
}

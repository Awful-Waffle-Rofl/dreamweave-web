import type { SkyFrameInput } from '@ac/acgl2';

/** The slice of SkyboxRenderer the acgl2 sky input reads (structural: the host passes the real one). */
export interface SkyClock {
  readonly currentTimeOfDay: number;
  readonly dayGroupIndex: number;
  readonly isWeatherEnabled: boolean;
  readonly isPlayerOutside: boolean;
  readonly isFogOverrideActive: boolean;
  readonly cloudTime: number;
}

/**
 * The sky input of the acgl2 FrameInput (A4.5): SkyboxRenderer keeps the clock, the day group and the draw-state switches; acgl2 evaluates and draws the objects
 * from them. One reused object (acgl2 reads it inside `beginFrame`), so a frame allocates nothing. `follow` is always false: retail anchors the non-weather objects
 * at the corner of the viewer's landblock (`GameSky::UpdatePosition` @ 00506dd0 gives them their own origin and only the viewer's cell), so there is no follow and no cloud
 * counter-scroll; the DreamWeave edition's follow + parallax (dreamweave/world/skyFollow.ts, owner ruling 2026-12-02) stays three.js-only.
 */
export function skyFrameSource(sky: SkyClock): () => SkyFrameInput {
  const out: SkyFrameInput = { dayGroup: -1, timeOfDay: 0, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: false };
  return () => {
    out.dayGroup = sky.dayGroupIndex;
    out.timeOfDay = sky.currentTimeOfDay;
    out.weatherEnabled = sky.isWeatherEnabled;
    out.playerOutside = sky.isPlayerOutside;
    out.fogOverrideActive = sky.isFogOverrideActive;
    out.cloudUvTime = sky.cloudTime;
    return out;
  };
}

/** The part of the graphics state the gate reads (GfxState.effects). */
export interface SkyEffects { sky: boolean; clouds: boolean; skydetail: boolean }

/**
 * Whether acgl2 (not three.js) draws the sky objects this frame: only while no Enhanced sky layer is on. Those layers (`sky`, `clouds`, `skydetail`) patch three's sky
 * meshes in place (sky and cloud detail, the layered clouds), so while any is on three keeps drawing them. No graphics state yet (boot) counts as all off.
 */
export function skyDrawnByAcgl2(effects: Readonly<SkyEffects> | null | undefined): boolean {
  return !effects || !(effects.sky || effects.clouds || effects.skydetail);
}

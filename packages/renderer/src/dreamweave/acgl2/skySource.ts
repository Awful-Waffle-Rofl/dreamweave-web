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
 * from them. One reused object (acgl2 reads it inside `beginFrame`), so a frame allocates nothing. `follow` is the DreamWeave placement rule
 * (dreamweave/world/skyFollow.ts: every preset, owner ruling 2026-12-02), a host switch, not retail.
 */
export function skyFrameSource(sky: SkyClock, follow: () => boolean): () => SkyFrameInput {
  const out: SkyFrameInput = { dayGroup: -1, timeOfDay: 0, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: false };
  return () => {
    out.dayGroup = sky.dayGroupIndex;
    out.timeOfDay = sky.currentTimeOfDay;
    out.weatherEnabled = sky.isWeatherEnabled;
    out.playerOutside = sky.isPlayerOutside;
    out.fogOverrideActive = sky.isFogOverrideActive;
    out.cloudUvTime = sky.cloudTime;
    out.follow = follow();
    return out;
  };
}

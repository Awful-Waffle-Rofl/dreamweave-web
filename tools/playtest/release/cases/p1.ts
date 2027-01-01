/** P-1: the Black Book season is open and its three marks pay once each (ACE #2930). The course itself is played by a person. */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { claimRun } from '../speed.ts';

export const p1: ReleaseCase = {
  id: 'P-1',
  title: 'The Black Book season',
  needs: { clients: ['staff', { role: 'plain', level: 150 }] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    // 3,000,000 + the UTC month: rotation serves season 3 as 3202701 during January 2027 (SpeedSeasonRotation).
    await claimRun(ctx, { id: 3202701, name: 'The Black Book', month: 'January 2027', marks: ['8:00', '7:00', '6:00'], timeCenti: 35000 });
  },
};

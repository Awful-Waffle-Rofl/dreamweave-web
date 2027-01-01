/** P-2: The Unsung Choir season, chosen through the rotation setting, pays at 5:00, 4:00 and 3:00 (ACE #2930). The course is played by a person. */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { claimRun } from '../speed.ts';
import { serverSettings } from '../thread.ts';

export const p2: ReleaseCase = {
  id: 'P-2',
  title: 'The Unsung Choir season',
  needs: { clients: ['staff', { role: 'plain', level: 80 }] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    await serverSettings(ctx, [{ kind: 'string', key: 'speed_season_rotation', value: '2' }]);
    await claimRun(ctx, { id: 2202701, name: 'The Unsung Choir', month: 'January 2027', marks: ['5:00', '4:00', '3:00'], timeCenti: 17000 });
  },
};

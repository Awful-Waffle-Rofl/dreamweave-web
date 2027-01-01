/**
 * Q-9: a Viridian Portal reward comes again after 20 hours, not 22 (ACE #2955). Staff stamps the wait row on a new character and reads
 * the next solve time back; the row is the character's own and is erased after.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { tail } from '../quest-kit.ts';
import { qst, target } from '../quests.ts';

const ROW = 'ViridianPortal2RewardWait';

/** Seconds of a `Can Solve: In d days, h hours, m minutes and, s seconds` line, or null. */
export function solveSeconds(line: string): number | null {
  const m = /Can Solve: In (\d+) days, (\d+) hours, (\d+) minutes and, (\d+) seconds/.exec(line);
  return m ? Number(m[1]) * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null;
}

export const q9: ReleaseCase = {
  id: 'Q-9',
  title: 'Viridian rewards after 20 hours',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 180,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    await target(ctx);
    ctx.restore(`erase ${ROW}`, async (raw) => {
      const bad = await qst(raw.staff, 'erase', ROW);
      if (bad) throw new Error(bad);
    });
    const bad = await qst(staff, 'stamp', ROW);
    ctx.require(bad === null, bad ?? '');
    const listed = await staff.send('@qst list ViridianPortal2*', { timeoutMs: 6000, quietMs: 900 });
    const line = listed.join('\n').split('\n').find((l) => l.includes('Can Solve'));
    const secs = line ? solveSeconds(line) : null;
    ctx.check('the next solve is about 20 hours away', secs !== null && secs > 20 * 3600 - 300 && secs <= 20 * 3600, line ?? `no Can Solve line: ${tail(listed)}`);
  },
};

/** W-3: The Awful Waffle (ACE #2908): what a script can see of it, and pictures. Its looks and its spells are for a person. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { findChampion, gather, Listener, nearby, startEvent, waitState, FIELD } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { teleloc } from './common.ts';

export const w3: ReleaseCase = {
  id: 'W-3',
  title: 'The Awful Waffle',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    const dir = join(process.cwd(), 'verification', 'release-check', 'W-3');
    mkdirSync(dir, { recursive: true });
    await gather(ctx, [plain]);
    const listener = await Listener.start([staff, plain]);
    ctx.log(await startEvent(ctx, { source: 'sky_rift', family: 'pancake_golem', goal: 'kill_boss', boss: 'awful_waffle', minDuration: 30 }));
    ctx.require(await waitState(ctx, 'Active', 180_000), 'the event never went Active');
    const arrival = await listener.until(ctx, () => listener.event('arrived') ?? null, 200_000);
    ctx.require(arrival, `the Awful Waffle was never announced: ${listener.tail()}`);
    const waffle = await findChampion(ctx, plain, 'Awful Waffle');
    ctx.require(waffle, 'the Awful Waffle was announced but is not in sight');
    ctx.check('the Awful Waffle arrives', true, `"${arrival!.line.text}"; seen ${waffle!.dist} m away as "${waffle!.name}"`);

    const golems = new Set<string>();
    const shots: string[] = [];
    // Step back so the whole figure is in the frame.
    await teleloc(ctx, staff, { ...FIELD, y: FIELD.y - 18 });
    for (let i = 1; i <= 6; i++) {
      for (const s of await nearby(plain, 150)) if (s.kind === 'monster' && /golem|pancake|flapjack|batter/i.test(s.name)) golems.add(s.name.replace(/^Champion /, '')); // "Champion X" is a stronger X, not another kind.
      for (const c of [staff, plain]) {
        const seen = (await nearby(c, 150)).find((s) => /Awful Waffle/i.test(s.name));
        if (seen) await c.evaluate(`(async () => { window.__acAgent.turn(${seen.bearing}); return true; })()`);
        await ctx.sleep(1500);
        const file = join(dir, `${c.role}-${i}.png`);
        await c.raw.screenshot(file).then(() => shots.push(file)).catch((e: unknown) => ctx.log(`picture failed: ${String(e).slice(0, 200)}`));
      }
      await ctx.sleep(4000);
    }
    ctx.check('three kinds of pancake golem', golems.size >= 3, `golem names seen: ${[...golems].join(', ') || 'none'}`);
    ctx.check('pictures taken', shots.length > 0, `${shots.length} files under ${dir}`);
    ctx.skip('a very large blue waffle (about 9.5 m) in a war mask', 'for a person: look at the pictures');
    ctx.skip('it casts fire war spells', 'for a person: watch it in game');
  },
};

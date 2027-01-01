/**
 * W-3: The Awful Waffle (ACE #2908): what a script can see of it, and pictures. Its looks and its spells are for a person.
 * Shortened: `--min-duration 110` brings the Waffle after 110 s in place of 300 s. Waves come every 40 s and every third one holds
 * the elite (Giant Pancake Golem), so the third wave, at 80 s, still comes before the Waffle and its thinner waves.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eliteEvidence, findChampion, gather, Listener, nearby, startEvent, waitState, FIELD } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { teleloc } from './common.ts';

const ELITE = 1009368; // Giant Pancake Golem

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
    ctx.log(await startEvent(ctx, { source: 'sky_rift', family: 'pancake_golem', goal: 'kill_boss', boss: 'awful_waffle', minDuration: 110 }));
    ctx.require(await waitState(ctx, 'Active', 180_000), 'the event never went Active');
    const golems = new Set<string>();
    const look = async (): Promise<void> => {
      // "Champion X" is a stronger X, not another kind.
      for (const s of await nearby(plain, 150)) if (s.kind === 'monster' && /Pancake Golem/.test(s.name)) golems.add(s.name.replace(/^Champion /, ''));
    };
    const arrival = await listener.until(ctx, () => listener.event('arrived') ?? null, 200_000, async () => { await look(); await ctx.sleep(3000); });
    ctx.require(arrival, `the Awful Waffle was never announced: ${listener.tail()}`);
    const waffle = await findChampion(ctx, plain, 'Awful Waffle');
    ctx.require(waffle, 'the Awful Waffle was announced but is not in sight');
    ctx.check('the Awful Waffle arrives', true, `"${arrival!.line.text}"; seen ${waffle!.dist} m away as "${waffle!.name}"`);

    const shots: string[] = [];
    // Step back so the whole figure is in the frame.
    await teleloc(ctx, staff, { ...FIELD, y: FIELD.y - 30 });
    for (let i = 1; i <= 6; i++) {
      await look();
      for (const c of [staff, plain]) {
        const seen = (await nearby(c, 150)).find((s) => /Awful Waffle/i.test(s.name));
        if (seen) await c.evaluate(`(async () => { window.__acAgent.turn(${seen.bearing}); return true; })()`);
        await ctx.sleep(1500);
        const file = join(dir, `${c.role}-${i}.png`);
        await c.raw.screenshot(file).then(() => shots.push(file)).catch((e: unknown) => ctx.log(`picture failed: ${String(e).slice(0, 200)}`));
      }
      await ctx.sleep(4000);
    }
    // The chat names monsters the looks missed (a hit, a resisted spell).
    await listener.poll();
    for (const l of listener.lines) for (const m of l.text.matchAll(/((?:Giant |Silver Dollar )?Pancake Golem)/g)) golems.add(m[1]!);
    const seen = `golem names seen: ${[...golems].join(', ') || 'none'}`;
    const file = process.env.AC_REALM_LOG;
    const log = file ? eliteEvidence(readFileSync(file, 'utf8'), ELITE) : null;
    // Fewer kinds is a finding only when a wave that holds the elite has spawned and the server's log shows no elite.
    if (golems.size >= 3 || log?.spawns.length) ctx.check('three kinds of pancake golem', true, `${seen}; server log: ${log?.spawns[0]?.trim() ?? 'not read'}`);
    else if (log && log.eliteWaves.length > 0) ctx.check('three kinds of pancake golem', false, `${seen}; no spawn of ${ELITE} although these waves hold it: ${log.eliteWaves.join(' || ')}`);
    else ctx.skip('three kinds of pancake golem', `${seen}; no wave that holds the elite had spawned`);
    ctx.check('pictures taken', shots.length > 0, `${shots.length} files under ${dir}`);
    ctx.skip('a very large blue waffle (about 9.5 m) in a war mask', 'for a person: look at the pictures');
    ctx.skip('it casts fire war spells', 'for a person: watch it in game');
  },
};

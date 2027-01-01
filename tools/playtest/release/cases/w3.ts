/**
 * W-3: The Awful Waffle (ACE #2908): what a script can see of it, and pictures. Its looks and its spells are for a person.
 * Shortened: `--min-duration 110` brings the Waffle after 110 s in place of 300 s. Waves come every 40 s and every third one holds
 * the elite (Giant Pancake Golem), so the third wave, at 80 s, still comes before the Waffle and its thinner waves.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eliteEvidence, findChampion, gather, Listener, nearby, startEvent, waitState } from '../event.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { teleloc } from './common.ts';
import { spotAt } from './w9.ts';

const ELITE = 1009368; // Giant Pancake Golem

const BOSS_RE = /Awful Waffle/i;
/** Far enough that the whole figure fits with sky above it. */
const CAMERA_M = 26;

/**
 * Pictures of the Waffle from one client: the golems around are smitten so nothing stands in the way, the camera client stands
 * CAMERA_M south of it facing north, its windows closed. A norender page draws one frame per `screenshot()`, so a few frames are
 * drawn first for the textures to arrive, then a burst is taken while the boss is casting.
 */
async function portrait(ctx: CaseContext, c: ReleaseClient, dir: string): Promise<string[]> {
  const shots: string[] = [];
  const boss = async () => (await nearby(c, 150)).find((s) => s.kind === 'monster' && BOSS_RE.test(s.name));
  const clear = async (): Promise<void> => {
    for (const g of (await nearby(c, 60)).filter((s) => s.kind === 'monster' && !s.dying && !BOSS_RE.test(s.name))) {
      if (await c.evaluate<boolean>(`window.__acAgent.select(${g.guid}).ok`)) await c.send('@smite', { timeoutMs: 600, quietMs: 200 });
    }
  };
  const draw = (): Promise<boolean> => c.evaluate<boolean>('(async () => !!(await window.__acAgent.screenshot()))()').catch(() => false);
  for (let round = 1; round <= 3; round++) {
    await clear();
    const seen = await boss();
    if (!seen) break;
    const me = await c.evaluate<{ x: number; y: number; z: number }>('window.__acAgent.self().pos');
    const at = { x: me.x + seen.dist * Math.sin((seen.bearing * Math.PI) / 180), y: me.y + seen.dist * Math.cos((seen.bearing * Math.PI) / 180), z: me.z };
    await teleloc(ctx, c, spotAt(at, CAMERA_M, 180, 0.1));
    await clear();
    const now = await boss();
    if (!now) break;
    await c.evaluate(`(async () => { window.__acAgent.closeWindow('all'); window.__acAgent.turn(${now.bearing}); return true; })()`);
    for (let i = 0; i < 6; i++) { await draw(); await ctx.sleep(400); }
    for (let i = 1; i <= 8; i++) {
      await draw();
      const d = (await boss())?.dist;
      const file = join(dir, `portrait-${round}-${i}.png`);
      await c.raw.screenshot(file).then(() => shots.push(file)).catch((e: unknown) => ctx.log(`picture failed: ${String(e).slice(0, 200)}`));
      ctx.log(`picture ${round}-${i}: the Waffle ${d ?? 'not in sight'} m away`);
    }
  }
  return shots;
}

export const w3: ReleaseCase = {
  id: 'W-3',
  title: 'The Awful Waffle',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 600,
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

    const shots = await portrait(ctx, staff, dir);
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

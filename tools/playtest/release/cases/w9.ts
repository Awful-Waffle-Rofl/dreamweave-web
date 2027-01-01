/**
 * W-9: Test Your Might goes on (ACE #2899): the Jump reaches later rounds with a crowd standing where the platforms form, and
 * Defense starts beside buildings. Nobody climbs: staff stands on each summit and brings the plain characters up, so the climbing
 * itself is not checked. Started without --rewards, so one address may hold several contestants. Private server only.
 */
import { readFileSync } from 'node:fs';
import { Listener, nearby, protect, requirePrivate, tymLogEvidence } from '../event.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { recall, summon, teleloc, type Spot } from './common.ts';

const LOST = /could not be set up|called off/;
/** Defense's enemies (test-your-might/tuning.json, defense.enemyWcids); its ring wisps are another wcid. */
const DEFENSE_ENEMIES = [1000307, 1000308];

/** A spot (cell and landblock-local position) `dist` metres at compass `bearing` from a global position. */
export function spotAt(from: { x: number; y: number; z: number }, dist: number, bearing: number, dz: number): Spot {
  const gx = from.x + dist * Math.sin((bearing * Math.PI) / 180);
  const gy = from.y + dist * Math.cos((bearing * Math.PI) / 180);
  const bx = Math.floor(gx / 192);
  const by = Math.floor(gy / 192);
  const x = gx - bx * 192;
  const y = gy - by * 192;
  const cell = (((bx << 24) | (by << 16)) >>> 0) + Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1;
  return { cell: cell >>> 0, x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100, z: Math.round((from.z + dz) * 100) / 100 };
}

/** The middle of the highest summit in sight (its panels stand with their origin on the top face). */
async function summit(ctx: CaseContext, c: ReleaseClient, above: number): Promise<{ spot: Spot; top: number; panels: number }> {
  const me = await c.evaluate<{ x: number; y: number; z: number }>('window.__acAgent.self().pos');
  const panels = (await nearby(c, 120)).filter((s) => /Summit/i.test(s.name) && me.z + s.dz > above);
  ctx.require(panels.length > 0, `no Skyward Summit panel above ${above} is in sight`);
  const at = panels.map((p) => ({ x: me.x + p.dist * Math.sin((p.bearing * Math.PI) / 180), y: me.y + p.dist * Math.cos((p.bearing * Math.PI) / 180), z: me.z + p.dz }));
  const top = Math.max(...at.map((p) => p.z));
  const level = at.filter((p) => top - p.z < 0.5);
  const x = level.reduce((n, p) => n + p.x, 0) / level.length;
  const y = level.reduce((n, p) => n + p.y, 0) / level.length;
  return { spot: spotAt({ x, y, z: top }, 0, 0, 0.3), top, panels: level.length };
}

export const w9: ReleaseCase = {
  id: 'W-9',
  title: 'Test Your Might goes on',
  needs: { clients: ['staff', 'plain', 'plain', 'plain'] },
  timeLimitS: 900,
  async run(ctx: CaseContext) {
    requirePrivate(ctx);
    const { staff } = ctx;
    const logFile = process.env.AC_REALM_LOG;
    const logStart = logFile ? readFileSync(logFile, 'utf8').length : 0;
    const plains = ctx.all.filter((c) => c.role === 'plain');
    const home = async (): Promise<void> => {
      await recall(ctx, staff, '/mp', 0x01f5);
      await staff.send('@telepoi Holtburg', { timeoutMs: 6000, quietMs: 2000 });
      await ctx.sleep(4000);
      for (const p of plains) await summon(ctx, staff, p);
    };
    await home();
    ctx.restore('no contest left running', async (c) => c.staff.send('@testyourmight stop', { timeoutMs: 4000, quietMs: 800 }));
    const listener = await Listener.start([staff, ...plains]);
    const heard = (re: RegExp, ms: number, from = 0) => listener.until(ctx, () => listener.find(re, from) ?? null, ms);

    // A contest an earlier case's event left behind would refuse this one.
    await staff.send('@testyourmight stop', { timeoutMs: 4000, quietMs: 800 });
    await staff.send('@testyourmight start jump', { until: /starting a jump contest|not started/, timeoutMs: 8000 });
    const one = await heard(/Jump round 1: climb|Test Your Might cannot be placed|could not be set up|too few qualified/, 90_000);
    ctx.require(one && /Jump round 1/.test(one.text), `the Jump did not start: ${listener.tail()}`);
    let above = -10_000;
    let reached = 1;
    for (let round = 1; round <= 2; round++) {
      await ctx.sleep(2000);
      const up = await summit(ctx, plains[0]!, above);
      above = up.top + 1;
      ctx.log(`round ${round} summit: ${up.panels} panels, top ${up.top}`);
      // Staff first: it stands on the summit, then brings the others onto it, so they all crowd the spot the next course grows from.
      await teleloc(ctx, staff, up.spot);
      for (const p of plains) await summon(ctx, staff, p);
      // A summon that moved nobody leaves no crowd up there, and then the next round proves nothing.
      for (const p of plains) {
        const top = new RegExp(`You reached the top of round ${round}\\.`);
        ctx.require(await listener.until(ctx, () => listener.find(top, 0, p.name) ?? null, 30_000), `${p.name} did not reach the top of round ${round}: ${listener.tail()}`);
      }
      const next = await heard(new RegExp(`Jump round ${round + 1}: climb|could not be set up|called off|Test Your Might \\(Jump\\)|no winner`), 60_000);
      if (!next || !next.text.includes(`Jump round ${round + 1}: climb`)) break;
      reached = round + 1;
    }
    const rounds = `rounds announced up to ${reached}: ${listener.lines.filter((l) => /Jump round \d|You reached the top/.test(l.text)).slice(-8).map((l) => `${l.who}: ${l.text}`).join(' | ')}`;
    ctx.check('the Jump reaches round 2 with a crowd standing where its platforms form', reached >= 2, rounds);
    ctx.check('and the round after that forms too', reached >= 3, rounds);
    ctx.check('the Jump never says "could not be set up"', !listener.find(/could not be set up/), listener.find(/could not be set up/)?.text ?? `${listener.lines.length} lines read from ${plains.length + 1} characters, none says it`);

    await staff.send('@testyourmight stop', { timeoutMs: 6000, quietMs: 1500 });
    await ctx.sleep(3000);
    await home();
    // Nobody may die: a character with a new one's health is down in seconds, and the enemies go with the contest.
    for (const c of [...plains, staff]) await protect(ctx, c);
    // Restores run last first, so this one stops Defense before the ones above make anyone mortal again.
    ctx.restore('Defense stopped before anyone is mortal again', async (c) => c.staff.send('@testyourmight stop', { timeoutMs: 4000, quietMs: 800 }));
    await listener.poll();
    const from = listener.lines.length;
    await staff.send('@testyourmight start defense', { until: /starting a defense contest|not started/, timeoutMs: 8000 });
    const begun = await heard(/Test Your Might begins now|cannot be placed|could not be set up|too few qualified/, 90_000, from);
    ctx.require(begun, `Defense said nothing: ${listener.tail()}`);
    const foes = await staff.waitFor(async () => {
      await listener.poll();
      const seen = (await nearby(staff, 60)).filter((s) => s.kind === 'monster' && DEFENSE_ENEMIES.includes(s.wcid ?? 0)).map((s) => s.name);
      if (seen.length === 0) await ctx.sleep(1000);
      return seen.length > 0 ? seen : null;
    }, 90_000);
    await ctx.sleep(30_000);
    await listener.poll();
    const bad = listener.lines.slice(from).find((l) => LOST.test(l.text) || /cannot be placed/.test(l.text));
    ctx.check('Defense starts beside the buildings and is not called off', !bad && !!foes && /begins now/.test(begun!.text),
      bad ? bad.text : `"${begun!.text}"; monsters: ${foes ? `${foes.length} (${[...new Set(foes)].join(', ')})` : 'none in 90 s'}; 30 s later no "called off"`);
    if (logFile) {
      const log = tymLogEvidence(readFileSync(logFile, 'utf8').slice(logStart));
      ctx.check('the server log agrees (no "[TYM]" warning)', log.bad.length === 0 && !!log.defense,
        log.bad.length > 0 ? log.bad.slice(0, 4).join(' || ') : log.defense?.line ?? 'no "Defense running" line in the server log');
    } else ctx.person('the server log agrees (no "[TYM]" warning): no server log is readable here');
    ctx.person('the climbing itself: here staff brings the characters up to each summit');
  },
};

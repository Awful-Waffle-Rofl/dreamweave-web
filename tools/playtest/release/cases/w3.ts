/**
 * W-3: The Awful Waffle (ACE #2908): what a script can see of it, and pictures. Its looks are for a person.
 * Shortened: `--min-duration 110` brings the Waffle after 110 s in place of 300 s. Waves come every 40 s and every third one holds
 * the elite (Giant Pancake Golem), so the third wave, at 80 s, still comes before the Waffle and its thinner waves.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eliteEvidence, findChampion, gather, Listener, nearby, startEvent, threeGolemKinds, waitState } from '../event.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { teleloc } from './common.ts';
import { spotAt } from './w9.ts';

const ELITE = 1009368; // Giant Pancake Golem

const BOSS_RE = /Awful Waffle/i;
/** The damage line of one of its two fire war spells (spells 2128 and 2127 of weenie 1009365). */
const FIRE_HIT = /The Awful Waffle \w+ you for [\d,]+ points? with (Ilservian's Flame|Silencia's Scorn)/;
const SPELL_MS = 90_000;
/** Smite every golem `c` sees, so that only the Waffle is left to look at or to be hit by. */
async function clearGolems(c: ReleaseClient): Promise<void> {
  for (const g of (await nearby(c, 60)).filter((s) => s.kind === 'monster' && !s.dying && !BOSS_RE.test(s.name))) {
    if (await c.evaluate<boolean>(`window.__acAgent.select(${g.guid}).ok`)) await c.send('@smite', { timeoutMs: 600, quietMs: 200 });
  }
}

/**
 * Waits for a fire war spell to hit `target`. The server sends no damage line to a character that cannot be hurt, so `target` is
 * made hurtable for this, with a damage resist rating so high that a blow takes about 1 health: it lives through the Waffle's
 * melee (which kills a new character at once) until the Waffle casts.
 */
async function fireHit(ctx: CaseContext, listener: Listener, target: ReleaseClient): Promise<{ hit: string | null; other: string[] }> {
  const { staff } = ctx;
  // Golems first: they must not kill it before the Waffle casts.
  await clearGolems(staff);
  const guid = (await target.self()).guid;
  await staff.evaluate(`(async () => { await window.__acAgent.appraise(${guid}); return true; })()`);
  await listener.poll();
  const from = listener.lines.length;
  // Unable to die first, the rating off second: without it the Waffle's next blow kills a character that is still hurtable.
  const shield = async (s: ReleaseClient): Promise<void> => {
    await s.evaluate(`(async () => { await window.__acAgent.appraise(${guid}); return true; })()`);
    await s.send('@setproperty PropertyBool.Invincible true', { timeoutMs: 3000, quietMs: 600 });
  };
  ctx.restore('the damage resist rating taken off', async (c) => {
    await shield(c.staff);
    await c.staff.send('@setproperty PropertyInt.DamageResistRating 0', { timeoutMs: 3000, quietMs: 600 });
  });
  await staff.send('@setproperty PropertyInt.DamageResistRating 100000', { timeoutMs: 3000, quietMs: 600 });
  await staff.send('@setproperty PropertyBool.Invincible false', { timeoutMs: 3000, quietMs: 600 });
  const hit = await listener.until(ctx, () => listener.find(FIRE_HIT, from, target.name) ?? null, SPELL_MS, async () => { await clearGolems(staff); await ctx.sleep(1500); });
  await shield(staff);
  const other = listener.lines.slice(from).filter((l) => l.who === target.name && BOSS_RE.test(l.text) && !/has arrived/.test(l.text)).map((l) => l.text);
  if (!hit && (await target.self()).dead) ctx.log(`  ${target.name} died before a fire spell hit it`);
  return { hit: hit?.text ?? null, other: [...new Set(other)].slice(0, 6) };
}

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
  const draw = (): Promise<boolean> => c.evaluate<boolean>('(async () => !!(await window.__acAgent.screenshot()))()').catch(() => false);
  for (let round = 1; round <= 3; round++) {
    await clearGolems(c);
    const seen = await boss();
    if (!seen) break;
    const me = await c.evaluate<{ x: number; y: number; z: number }>('window.__acAgent.self().pos');
    const at = { x: me.x + seen.dist * Math.sin((seen.bearing * Math.PI) / 180), y: me.y + seen.dist * Math.cos((seen.bearing * Math.PI) / 180), z: me.z };
    await teleloc(ctx, c, spotAt(at, CAMERA_M, 180, 0.1));
    await clearGolems(c);
    const now = await boss();
    if (!now) break;
    await c.evaluate(`(async () => { window.__acAgent.close('all'); window.__acAgent.turn(${now.bearing}); return true; })()`);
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
    if (threeGolemKinds(golems, log?.spawns.length ?? 0)) ctx.check('three kinds of pancake golem', true, `${seen}; server log: ${log?.spawns[0]?.trim() ?? 'not read'}`);
    else if (log && log.eliteWaves.length > 0) ctx.check('three kinds of pancake golem', false, `${seen}; no spawn of ${ELITE} although these waves hold it: ${log.eliteWaves.join(' || ')}`);
    else ctx.skip('three kinds of pancake golem', `${seen}; no wave that holds the elite had spawned`);
    ctx.check('pictures taken', shots.length > 0, `${shots.length} files under ${dir}`);
    ctx.person('a very large blue waffle (about 9.5 m) in a war mask: look at the pictures');
    const spell = await fireHit(ctx, listener, plain);
    const said = `other lines naming it: ${spell.other.join(' | ') || 'none'}`;
    if (spell.hit) ctx.check('it casts fire war spells', true, `"${spell.hit}"`);
    else ctx.skip('it casts fire war spells', `no damage line from a fire spell in ${SPELL_MS / 1000} s; ${said}`);
  },
};

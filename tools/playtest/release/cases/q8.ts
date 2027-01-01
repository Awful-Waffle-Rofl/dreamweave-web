/**
 * Q-8: creature directions go to a place the creature reliably stands (ACE #2910). The plan's step (Overlord's Sword, Tumerok Major)
 * pins the fort door from its text, so the creature lookup itself is asked: `@test navto npc` with the creature list of the change.
 * The reply names the winning cell. It is asked several times from each place, so a random pick would show: from beside the
 * standing Tumerok Major (landblock 0xDB76), from about 500 m off, and from beside the 1 percent High Tumerok camp (0xF45A).
 * The asker's realm is the server's own `[REALM]` line: the route starts from the realm copy the asker is in.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { found, goTo, outdoorCell, requireRealm, tail, type Place } from '../quest-kit.ts';
import { routeSummary, type RouteStep } from './route.ts';
import { landblockOf } from './common.ts';

// The creature list of ACE #2910's own check.
const TUMEROKS = '23565,226,2482,4104,229,4103,6014,228';
const ASKS = 5;
// The standing Major is at DB76 164.4 93.9. The far place is about 500 m from it, on ground a world spawn row stands on.
const BY_MAJOR: Place = { cell: outdoorCell(0xdb76, 160, 90), x: 160, y: 90, z: 16.5, realm: 0 };
const FAR: Place = { cell: outdoorCell(0xda74, 119.1, 38.4), x: 119.1, y: 38.4, z: 18.5, realm: 0 };
const BY_CAMP: Place = { cell: 0xf45a0032, x: 151.1, y: 30, z: 90, realm: 0 };

const ANSWER = /\bnavto (OK|ERR|PEND)\b/;

export interface NavtoReply { status: 'OK' | 'ERR' | 'PEND'; cell: string | null; line: string }

/**
 * The `@@T1 ... navto` answer among chat lines, or null. Only OK is a route: an ERR (no route) carries the destination cell too, and
 * PEND means the server is still loading and expects the same request again.
 */
export function navtoReply(lines: readonly string[]): NavtoReply | null {
  for (const l of lines) {
    const status = ANSWER.exec(l)?.[1] as NavtoReply['status'] | undefined;
    if (status) return { status, cell: /\bcell=([0-9A-F]{8})\b/.exec(l)?.[1] ?? null, line: l.slice(Math.max(0, l.indexOf('@@T1'))) };
  }
  return null;
}

interface Pick { cell: string; line: string }

/** The route the page was sent for the newest navto, in words, as far as the page keeps one. */
async function steps(staff: ReleaseClient): Promise<string> {
  const state = await staff.evaluate<{ kind?: string; steps?: RouteStep[] } | string>('(() => { const d = window.acDebug; return d && d.navState ? d.navState() : "missing"; })()');
  if (typeof state === 'string' || !state.steps?.length) return `the page holds no route (${typeof state === 'string' ? state : state.kind ?? 'no state'})`;
  return routeSummary(state.steps);
}

/** Go there (the realm is asked of the server) and ask `ASKS` times; a PEND answer is asked again. */
async function ask(ctx: CaseContext, staff: ReleaseClient, from: string, at: Place): Promise<Pick[]> {
  await goTo(ctx, staff, at);
  const realm = await requireRealm(ctx, staff, at.realm ?? 0);
  await staff.evaluate('window.acDebug && window.acDebug.navStop && window.acDebug.navStop()');
  const picks: Pick[] = [];
  for (let tries = 0; picks.length < ASKS && tries < ASKS + 8; tries++) {
    // The route starts where the asker stands, so each ask proves it is still there and alive.
    const me = await staff.self();
    const cell = `0x${(me.cell >>> 0).toString(16).toUpperCase()}`;
    ctx.require(!me.dead && landblockOf(me.cell) === landblockOf(at.cell), `${staff.name} is not at ${from} when asking: cell ${cell}${me.dead ? ', dead' : ''}`);
    const seq = `q8${from}${tries}`;
    const lines = await staff.send(`@test #${seq} navto npc ${TUMEROKS}`, { until: new RegExp(`@@T1 ${seq} ${ANSWER.source}`), timeoutMs: 30_000 });
    const reply = navtoReply(lines.filter((l) => l.includes(`@@T1 ${seq} `)));
    if (reply?.status === 'PEND') { await staff.sleep(4000); continue; }
    ctx.require(reply?.status === 'OK' && reply.cell, `@test navto gave no route from ${from}: ${reply?.line ?? (lines.slice(-4).join(' | ') || 'no answer')}`);
    ctx.log(`  from ${from} (standing in ${cell}, ${realm}), ask ${picks.length + 1}: ${reply!.line}`);
    await staff.sleep(1500);
    if (picks.length === 0) ctx.log(`  from ${from}, route steps: ${await steps(staff)}`);
    picks.push({ cell: reply!.cell!, line: `${realm}; ${reply!.line}` });
  }
  ctx.require(picks.length === ASKS, `only ${picks.length} of ${ASKS} asks from ${from} were answered`);
  return picks;
}

const lb = (cell: string): string => cell.slice(0, 4);
const list = (picks: Pick[]): string => picks.map((p) => p.cell).join(', ');

export const q8: ReleaseCase = {
  id: 'Q-8',
  title: 'Creature directions pick a steady spot',
  needs: { clients: ['staff'] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    // The Tumeroks at both places are strong enough to kill the asker.
    ctx.restore('attackable again', (raw) => raw.staff.send('@attackable on', { timeoutMs: 3000, quietMs: 500 }));
    const calm = await staff.send('@attackable off', { until: /Monsters will only attack you if provoked/i, timeoutMs: 5000 });
    ctx.require(found(calm, /only attack you if provoked/i), `@attackable off did not take: ${tail(calm)}`);
    const near = await ask(ctx, staff, 'beside', BY_MAJOR);
    ctx.check('beside the Tumerok Major the route goes to landblock 0xDB76', near.every((p) => lb(p.cell) === 'DB76'), `${ASKS} asks: ${list(near)}; first reply: ${near[0]!.line}`);
    const far = await ask(ctx, staff, 'far', FAR);
    ctx.check('from about 500 m off the route goes to landblock 0xDB76', far.every((p) => lb(p.cell) === 'DB76'), `${ASKS} asks: ${list(far)}; first reply: ${far[0]!.line}`);
    const camp = await ask(ctx, staff, 'f45a', BY_CAMP);
    ctx.check('from beside the random camp the route does not go to 0xF45A', camp.every((p) => lb(p.cell) !== 'F45A'), `${ASKS} asks: ${list(camp)}; first reply: ${camp[0]!.line}`);
    ctx.check('the same spot every time from each place', [near, far, camp].every((picks) => new Set(picks.map((p) => p.cell)).size === 1), `beside: ${list(near)}; far: ${list(far)}; camp: ${list(camp)}`);
    ctx.person("on the Tumerok Major step of Overlord's Sword, ask for Directions and see where they lead: the script judges the creature lookup, not the step's own pin");
  },
};

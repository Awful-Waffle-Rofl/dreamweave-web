/** B-14: peace mode after a logout (web #1032). Combat mode is entered with the player's own key, then logout and login without a reload. */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { handOver } from './common.ts';
import { press, relog, staffTargets } from '../web.ts';

const DAGGER_WCID = 314;
const mode = async (c: ReleaseClient): Promise<string> => c.evaluate<string>("(() => { const m = window.__acAgent.self(); return `client ${m.combatMode}, server ${m.serverMode || m.combatMode}`; })()");

export const b14: ReleaseCase = {
  id: 'B-14',
  title: 'Peace mode after a logout',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 240,
  async run(ctx: CaseContext) {
    const staff = ctx.staff, c = ctx.plain;
    await staffTargets(ctx, staff, c);
    await handOver(ctx, staff, c, DAGGER_WCID);
    const dagger = (await c.inventory()).find((i) => i.wcid === DAGGER_WCID);
    ctx.require(dagger, 'no weapon was handed over');
    const eq = await c.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.equip(${JSON.stringify(`#${dagger.guid.toString(16)}`)})`);
    ctx.require(eq.ok, `could not wield the weapon: ${eq.message}`);
    await c.sleep(2000);
    await press(c, 'ToggleCombatMode');
    ctx.require(await c.waitFor(async () => (await c.self()).combatMode === 'melee', 8000), `one toggle did not enter combat before the logout: ${await mode(c)}`);
    await c.sleep(2000);
    const before = await mode(c);
    await relog(ctx, c);
    const arrived = await mode(c);
    ctx.check('you arrive in peace mode', (await c.self()).combatMode === 'peace' && !/melee|missile|magic/.test(arrived), `before the logout: ${before}; after the login: ${arrived}`);
    await press(c, 'ToggleCombatMode');
    const entered = await c.waitFor(async () => (await c.self()).combatMode === 'melee', 6000);
    await c.sleep(2000);
    ctx.check('one toggle enters combat', entered !== null && (await c.self()).combatMode === 'melee', `after one press: ${await mode(c)}`);
  },
};

/**
 * M-11: an attuned Beast Effigy's appraisal names the roles and elements of its creature (ACE #2919, #2940). Staff attunes one effigy
 * to Sirrocco (14878) and one to Thief (1218) on a remote spot: create the creature, use the effigy on it, delete the creature.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { ensureHeld, recall } from './common.ts';
import { api, clearMonsters, found, goTo, guidArg, q, tail } from '../quest-kit.ts';

const EFFIGY = 1003152;
const SPOT = { cell: 0x49f0001c, x: 92, y: 77, z: 170.5 };

async function attune(ctx: CaseContext, staff: ReleaseClient, creature: number, name: string): Promise<string> {
  const before = new Set((await staff.inventory()).filter((i) => i.wcid === EFFIGY).map((i) => i.guid));
  await ensureHeld(ctx, staff, EFFIGY, before.size + 1);
  const effigy = (await staff.inventory()).find((i) => i.wcid === EFFIGY && !before.has(i.guid));
  ctx.require(effigy, 'the new effigy is not in the staff pack');
  ctx.restore(`destroy the ${name} effigy`, async (raw) => {
    await api(raw.staff, `appraise(${guidArg(effigy.guid)})`);
    await raw.staff.send('@delete', { timeoutMs: 3000, quietMs: 500 });
  });
  await staff.send(`@create ${creature}`, { timeoutMs: 3000, quietMs: 300 });
  const target = await staff.waitFor(async () => staff.evaluate<number>(`(window.__acAgent.observe({ radius: 20, max: 60, full: true }).nearby.find((o) => o.name === ${q(name)}) || {}).guid || 0`), 8000);
  ctx.require(target, `the created ${name} is not in view`);
  const since = await staff.mark();
  await staff.evaluate(`window.__acAgent.useOn(${guidArg(effigy.guid)}, ${guidArg(target)})`);
  await staff.sleep(5000);
  const lines = await staff.linesSince(since);
  await staff.evaluate(`window.__acAgent.select(${guidArg(target)})`);
  await staff.sleep(800);
  await staff.send('@delete', { timeoutMs: 3000, quietMs: 500 });
  const r = await api(staff, `appraise(${guidArg(effigy.guid)})`);
  ctx.require(r.message, `no appraisal text for the effigy; after the use: ${tail(lines)}`);
  return `${r.message.replace(/\s+/g, ' ')} [after the use: ${tail(lines, 2)}]`;
}

export const m11: ReleaseCase = {
  id: 'M-11',
  title: 'Beast Effigy names roles and elements',
  needs: { clients: ['staff'] },
  timeLimitS: 240,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    await recall(ctx, staff, '/mp', 0x01f5);
    await goTo(ctx, staff, SPOT);
    await clearMonsters(ctx, staff, []);
    const sirrocco = await attune(ctx, staff, 14878, 'Sirrocco');
    ctx.check("Sirrocco's effigy names three roles and two elements", found([sirrocco], /Roles: mage, melee hybrid, melee fighter\. Elements: cold, fire\./) !== null, sirrocco);
    const thief = await attune(ctx, staff, 1218, 'Thief');
    ctx.check("Thief's effigy names the missile fighter role and its elements", found([thief], /Roles: missile fighter\. Elements: [a-z, ]+\./) !== null && !/melee/.test(thief.split('[after')[0]!.split('Roles:')[1] ?? ''), thief);
  },
};

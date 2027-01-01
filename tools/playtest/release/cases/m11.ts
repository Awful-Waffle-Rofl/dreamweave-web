/**
 * M-11: an attuned Beast Effigy's appraisal names the roles and elements of its creature (ACE #2919, #2940). Staff attunes one effigy
 * to Sirrocco (14878) and one to Thief (1218) on a remote spot: create the creature, use the effigy on it, delete the creature.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { ensureHeld } from './common.ts';
import { api, clearMonsters, found, goTo, guidArg, nearby, tail } from '../quest-kit.ts';

const EFFIGY = 1003152;
const SPOT = { cell: 0x4fc30025, x: 103, y: 96, z: 0.01 }; // flat ground at a remote lifestone

async function attune(ctx: CaseContext, staff: ReleaseClient, creature: number, name: string): Promise<string> {
  const before = new Set((await staff.inventory()).filter((i) => i.wcid === EFFIGY).map((i) => i.guid));
  await ensureHeld(ctx, staff, EFFIGY, before.size + 1);
  const effigy = (await staff.inventory()).find((i) => i.wcid === EFFIGY && !before.has(i.guid));
  ctx.require(effigy, 'the new effigy is not in the staff pack');
  const held = async (c: ReleaseClient): Promise<boolean> => (await c.inventory()).some((i) => i.guid === effigy.guid);
  // `@delete` takes the selected creature before the examined item, so each is selected first. Restores run last first.
  ctx.restore(`destroy the ${name} effigy`, async (raw) => {
    const picked = await api(raw.staff, `select(${guidArg(effigy.guid)})`);
    if (!picked.ok) throw new Error(`could not select the effigy: ${picked.message}`);
    await api(raw.staff, `appraise(${guidArg(effigy.guid)})`);
    const said = await raw.staff.send('@delete', { timeoutMs: 3000, quietMs: 500 });
    await raw.staff.sleep(1000);
    if (await held(raw.staff)) throw new Error(`the effigy is still in the pack: ${tail(said)}`);
  });
  let target = 0;
  const remove = async (c: ReleaseClient): Promise<void> => {
    const picked = await api(c, `select(${guidArg(target)})`);
    if (!picked.ok) throw new Error(`could not select the created ${name}: ${picked.message}`);
    await c.sleep(800);
    const said = await c.send('@delete', { timeoutMs: 3000, quietMs: 500 });
    // A refused delete leaves the monster; the restore then tries again.
    const gone = await c.waitFor(async () => !(await nearby(c, 200)).some((o) => o.guid >>> 0 === target >>> 0), 6000);
    if (gone === null) throw new Error(`the created ${name} is still there after @delete: ${tail(said)}`);
    target = 0;
  };
  ctx.restore(`remove the created ${name}`, async (raw) => { if (target) await remove(raw.staff); });
  const created = await staff.send(`@create ${creature}`, { until: /has created /i, timeoutMs: 8000 });
  target = Number(/has created .*\((0x[0-9A-F]+)\)/i.exec(created.join(' '))?.[1] ?? 0);
  ctx.require(target, `@create ${creature} made nothing: ${tail(created)}`);
  await staff.sleep(1500);
  const since = await staff.mark();
  await staff.evaluate(`window.__acAgent.useOn(${guidArg(effigy.guid)}, ${guidArg(target)})`);
  await staff.sleep(5000);
  const lines = await staff.linesSince(since);
  await remove(staff);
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
    await goTo(ctx, staff, SPOT);
    await clearMonsters(ctx, staff, []);
    const sirrocco = await attune(ctx, staff, 14878, 'Sirrocco');
    ctx.check("Sirrocco's effigy names three roles and two elements", found([sirrocco], /Roles: mage, melee hybrid, melee fighter\. Elements: cold, fire\./) !== null, sirrocco);
    const thief = await attune(ctx, staff, 1218, 'Thief');
    ctx.check("Thief's effigy names the missile fighter role and its elements", found([thief], /Roles: missile fighter\. Elements: pierce, cold, acid, lightning\./) !== null, thief);
  },
};

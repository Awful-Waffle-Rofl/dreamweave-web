/** T-1: an Elemental Pillar's portals open on the pillar's floor, reachable and clear of the exit (ACE #2932). Three Threads. */
import { protect } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { endAfter, enter, ensureThreads, giveGem, encounterPlace, groupPortals, leave, measurePortals, objects, parsePointAt, PILLARS, where, WCID, type Obj, type Where } from '../thread.ts';
import { recall, teleloc } from './common.ts';

const THREADS = 3;
const START_LINE = /The pillar hums awake and portals tear open/;

export const t1: ReleaseCase = {
  id: 'T-1',
  title: 'Pillar portals on the right floor',
  needs: { clients: ['staff'] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    await ensureThreads(ctx);
    await recall(ctx, staff, '/mp', 0x01f5);
    await protect(ctx, staff);
    endAfter(ctx, [staff]);
    for (let n = 1; n <= THREADS; n++) {
      const gem = await giveGem(ctx, staff, { level: 220, tier: 3, mods: 0, dungeon: 'marauders_lair' });
      await enter(ctx, staff, gem);
      const seen = new Map<number, Obj>();
      const note = async (): Promise<Obj[]> => {
        const now = await objects(staff, 300);
        for (const o of now.filter((x) => x.wcid === WCID.exitPortal)) seen.set(o.guid, o);
        return now;
      };
      await note();
      // The run must have finished populating before a pillar can be placed.
      let placed = '';
      const queued = await staff.waitFor(async () => { placed = await encounterPlace(staff, 'defense'); if (/Queued /.test(placed)) return true; await ctx.sleep(3000); return null; }, 45_000);
      const at = parsePointAt(placed);
      ctx.require(queued !== null && at, `Thread ${n}: no pillar could be placed: ${placed}`);
      await teleloc(ctx, staff, { cell: at!.cell, x: at!.x + 1.5, y: at!.y, z: at!.z });
      const pillar = await staff.waitFor(async () => (await note()).find((o) => o.wcid !== undefined && PILLARS.includes(o.wcid)), 15_000);
      ctx.require(pillar, `Thread ${n}: no Elemental Pillar in sight after: ${placed}`);
      const beside: Where = await where(staff);
      await staff.agent.walkTo(`#${pillar!.guid.toString(16)}`, { within: 2, timeoutS: 15, clear: false });
      const since = await staff.mark();
      await staff.evaluate(`(async () => { window.__acAgent.stopMoving(); await window.__acAgent.use(${pillar!.guid}); return true; })()`);
      const started = await staff.waitLine(START_LINE, since, 15_000);
      ctx.require(started.line, `Thread ${n}: using the pillar did not start it: ${started.lines.slice(-4).join(' | ') || 'no line'}`);
      await ctx.sleep(3000);
      const portals = groupPortals(await note());
      ctx.require(portals.length > 0, `Thread ${n}: the pillar started but no portal layer is in sight`);
      const rows = measurePortals(pillar!, portals, [...seen.values()]);
      const exits = seen.size === 0 ? 'no exit portal in view' : `${seen.size} exit portal(s) seen`;
      for (const [i, m] of rows.entries()) {
        const p = m.portal;
        const label = `Thread ${n} portal ${i + 1} of ${rows.length}`;
        ctx.check(`${label}: on the pillar's floor`, Math.abs(m.dz) <= 4, `floor under the portal ${p.floorZ}, pillar ${Math.round(pillar!.z * 100) / 100} (difference ${m.dz} m, floors are 6 m apart); ${m.fromPillar} m from the pillar`);
        // The measured centre of the layers sits up to half a metre off the portal's own point.
        ctx.check(`${label}: at least 5 m from the exit`, m.fromExit === null || m.fromExit >= 4.5, m.fromExit === null ? `${exits}: farther than the view` : `${m.fromExit} m to the nearest exit portal (${exits})`);
        await teleloc(ctx, staff, { cell: beside.cell, x: beside.x, y: beside.y, z: beside.z });
        const point = { cell: p.cell, x: p.x, y: p.y, z: p.floorZ };
        let walk = await staff.agent.walkToPoint!(point, 1.5, 45_000);
        if (!walk.ok) {
          ctx.log(`${label}: first walk failed (${walk.text}); clearing the monsters and walking again`);
          await staff.send('@smite all', { timeoutMs: 3000, quietMs: 800 });
          await teleloc(ctx, staff, { cell: beside.cell, x: beside.x, y: beside.y, z: beside.z });
          walk = await staff.agent.walkToPoint!(point, 1.5, 45_000);
        }
        const end = await where(staff);
        const off = Math.hypot(end.x - p.x, end.y - p.y);
        ctx.check(`${label}: reachable on foot from the pillar`, off <= 2.5 && Math.abs(end.z - p.floorZ) <= 2, `walked to (${end.x.toFixed(1)}, ${end.y.toFixed(1)}, ${end.z.toFixed(1)}), ${off.toFixed(1)} m from the portal's centre (${p.x}, ${p.y}, ${p.floorZ}); walk: ${walk.ok ? 'arrived' : walk.text.slice(0, 160)}`);
      }
      await staff.send('@dd end', { until: /Ended|No such/, timeoutMs: 8000 });
      await ctx.sleep(3000);
      await leave(ctx, staff);
    }
  },
};

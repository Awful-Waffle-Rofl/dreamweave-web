/**
 * T-1: an Elemental Pillar's portals open on the pillar's floor, reachable and clear of the exit (ACE #2932). The plan's Marauder's Lair,
 * four dungeons of many floors (the ones where most point pairs 8 to 25 m apart lie more than 4 m apart in height, so a floor-blind rule
 * would pick another floor), and the Taut pillar, whose row opens 2 to 3 portals (encounters.json).
 */
import { protect } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { aroundPillar, encounterList, endAfter, enter, ensureThreads, giveGem, encounterPlace, landblockPoints, parseOpened, PORTAL_LAYERS, portalPlacements, walkVerdict, groupPortals, leave, measurePortals, objects, parsePointAt, PILLARS, where, WCID, type Obj, type Where } from '../thread.ts';
import { recall, teleloc } from './common.ts';

const THREADS = [
  { dungeon: 'marauders_lair', kind: 'defense' },
  { dungeon: 'marauders_lair', kind: 'defense_taut' },
  { dungeon: 'defiled_temple_asylum', kind: 'defense' },
  { dungeon: 'crystal_mine', kind: 'defense' },
  { dungeon: 'crystal_mine', kind: 'defense_taut' },
  { dungeon: 'moarsman_tunnels', kind: 'defense' },
  { dungeon: 'tiny_hive', kind: 'defense' },
];
const START_LINE = /The pillar hums awake and portals tear open/;

export const t1: ReleaseCase = {
  id: 'T-1',
  title: 'Pillar portals on the right floor',
  needs: { clients: ['staff'] },
  timeLimitS: 1500,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    await ensureThreads(ctx);
    await recall(ctx, staff, '/mp', 0x01f5);
    await protect(ctx, staff);
    endAfter(ctx, [staff]);
    let most = 0;
    let exitsMeasured = 0;
    for (const [i0, { dungeon, kind }] of THREADS.entries()) {
      const n = `${i0 + 1} (${dungeon}, ${kind})`;
      try {
        const gem = await giveGem(ctx, staff, { level: 220, tier: 3, mods: 0, dungeon });
        await enter(ctx, staff, gem);
        const seen = new Map<number, Obj>();
        const layers = new Map<number, Obj>();
        const note = async (): Promise<Obj[]> => {
          const now = await objects(staff, 300);
          for (const o of now.filter((x) => x.wcid === WCID.exitPortal)) seen.set(o.guid, o);
          for (const o of now.filter((x) => x.wcid !== undefined && PORTAL_LAYERS.includes(x.wcid))) layers.set(o.guid, o);
          return now;
        };
        // The exit portal can appear a little after the entry, and only the entry room is sure to see it.
        await staff.waitFor(async () => { await note(); return seen.size > 0 ? true : null; }, 30_000);
        // The run must have finished populating before a pillar can be placed.
        let placed = '';
        const queued = await staff.waitFor(async () => {
          placed = await encounterPlace(staff, kind);
          if (/Queued |No point fits/.test(placed)) return true;
          await ctx.sleep(3000);
          return null;
        }, 45_000);
        const at = parsePointAt(placed);
        if (/No point fits/.test(placed)) {
          const why = `this dungeon could not host the pillar, so nothing was checked in it: ${placed.slice(0, 200)}`;
          // The plan's own dungeon must host one: without it the case has not checked what the plan asks.
          if (dungeon === 'marauders_lair') ctx.skip(`Thread ${n}`, why); else ctx.person(`Thread ${n}: ${why}`);
          await staff.send('@dd end', { until: /Ended|No such/, timeoutMs: 8000 });
          await ctx.sleep(2000);
          await leave(ctx, staff);
          continue;
        }
        ctx.require(queued !== null && at, `Thread ${n}: no pillar could be placed: ${placed}`);
        await teleloc(ctx, staff, { cell: at!.cell, x: at!.x + 1.5, y: at!.y, z: at!.z });
        const pillar = await staff.waitFor(async () => (await note()).find((o) => o.wcid !== undefined && PILLARS.includes(o.wcid)), 15_000);
        ctx.require(pillar, `Thread ${n}: no Elemental Pillar in sight after: ${placed}`);
        const beside: Where = await where(staff);
        const since = await staff.mark();
        await staff.evaluate(`(async () => { window.__acAgent.stopMoving(); await window.__acAgent.use(${pillar!.guid}); return true; })()`);
        const started = await staff.waitLine(START_LINE, since, 15_000);
        ctx.require(started.line, `Thread ${n}: using the pillar did not start it: ${started.lines.slice(-4).join(' | ') || 'no line'}`);
        await ctx.sleep(3000);
        // How many portals the server opened; a client in a dungeon is only sent the ones in the cells it can see, so staff go and look.
        const opened = parseOpened(await encounterList(staff));
        ctx.require(opened, `Thread ${n}: @dd encounter list has no "portal(s) opened" line`);
        ctx.check(`Thread ${n}: the server opened its portals`, opened!.portals > 0 && opened!.layers === opened!.portals * 5, opened!.line);
        await note();
        const found = (): number => groupPortals([...layers.values()]).length;
        let visited = 0;
        for (const at2 of aroundPillar(landblockPoints(beside.cell >>> 16), pillar!)) {
          if (found() >= opened!.portals) break;
          await teleloc(ctx, staff, at2);
          await ctx.sleep(800);
          await note();
          visited++;
        }
        const portals = groupPortals([...layers.values()]);
        ctx.require(portals.length === opened!.portals, `Thread ${n}: ${portals.length} of ${opened!.portals} portals found after looking from ${visited} points around the pillar`);
        ctx.log(`Thread ${n}: ${portals.length} portal(s) found, looking from ${visited} point(s) beside the pillar's own`);
        most = Math.max(most, portals.length);
        // The exits: the dungeon's own portal placements (a Thread puts its exit there), and any exit portal seen.
        const placedExits = portalPlacements(beside.cell >>> 16);
        const rows = measurePortals(pillar!, portals, [...placedExits, ...seen.values()]);
        const exits = `${placedExits.length} portal placement(s) in the landblock, ${seen.size} exit portal(s) seen`;
        for (const [i, m] of rows.entries()) {
          const p = m.portal;
          const label = `Thread ${n} portal ${i + 1} of ${rows.length}`;
          ctx.check(`${label}: on the pillar's floor`, Math.abs(m.dz) <= 4, `floor under the portal ${p.floorZ}, pillar ${Math.round(pillar!.z * 100) / 100} (difference ${m.dz} m, floors are 6 m apart); ${m.fromPillar} m from the pillar`);
          // The measured centre of the layers sits up to half a metre off the portal's own point.
          if (m.fromExit === null) ctx.person(`${label}: this dungeon has no exit portal to measure from (${exits})`);
          else { exitsMeasured++; ctx.check(`${label}: at least 5 m from the exit`, m.fromExit >= 4.5, `${m.fromExit} m to the nearest exit portal (${exits})`); }
          await teleloc(ctx, staff, { cell: beside.cell, x: beside.x, y: beside.y, z: beside.z });
          const point = { cell: p.cell, x: p.x, y: p.y, z: p.floorZ };
          const from = await where(staff);
          let walk = await staff.agent.walkToPoint!(point, 1.5, 45_000);
          if (!walk.ok) {
            ctx.log(`${label}: first walk failed (${walk.text}); clearing the monsters and walking again`);
            await staff.send('@smite all', { timeoutMs: 3000, quietMs: 800 });
            await teleloc(ctx, staff, { cell: beside.cell, x: beside.x, y: beside.y, z: beside.z });
            walk = await staff.agent.walkToPoint!(point, 1.5, 45_000);
          }
          const end = await where(staff);
          const off = Math.hypot(end.x - p.x, end.y - p.y);
          const verdict = walkVerdict(from, end, point);
          const walked = `walked to (${end.x.toFixed(1)}, ${end.y.toFixed(1)}, ${end.z.toFixed(1)}), ${off.toFixed(1)} m from the portal's centre (${p.x}, ${p.y}, ${p.floorZ}); walk: ${walk.ok ? 'arrived' : walk.text.slice(0, 160)}`;
          if (verdict === 'never-moved') ctx.skip(`${label}: reachable on foot from the pillar`, `the walker never moved: ${walked}`);
          else ctx.check(`${label}: reachable on foot from the pillar`, verdict === 'reached', walked);
        }
        await staff.send('@dd end', { until: /Ended|No such/, timeoutMs: 8000 });
        await ctx.sleep(3000);
        await leave(ctx, staff);
      } catch (e) {
        // One dungeon that does not get to its check blocks the case without hiding the others.
        ctx.skip(`Thread ${n}`, (e as Error).message.slice(0, 400));
        await staff.send('@dd end', { until: /Ended|No such|Stand inside/, timeoutMs: 8000 });
        await recall(ctx, staff, '/mp', 0x01f5);
      }
    }
    ctx.require(exitsMeasured > 0, 'no portal had an exit to measure from, so the 5 m rule was never checked');
    ctx.check('more than one portal opened at least once', most > 1, `most portals around one pillar: ${most}`);
  },
};

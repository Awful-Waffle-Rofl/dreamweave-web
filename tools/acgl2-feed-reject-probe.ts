/**
 * Why the acgl2 object feed leaves objects on three.js: groups every server object the page holds by (wcid, name, decline reason), from the feed's own
 * `FeedWhy` tally (objectFeed.ts `traceWhy` / `whyOf`). Needs a debug build, so run it through the live wrapper (a crowd scenario goes through
 * tools/crowd-spot-lock.sh like every crowd job):
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-feed-reject-probe.ts --scenario inn-a9b4 --label reject-inn [--runs-dir runs-acgl2] [--frames 30] [--query acgl2feedfx=0]
 *
 * `--inject` also puts per-part translucency / a hidden part / script luminosity on the first two drawn creatures, NPCs or players and prints what the layer holds for them (a creature mid fade must stay drawn).
 * Output: <runs-dir>/<label>/feed-reject.json and a table on stdout (one line per wcid and reason, the reasons by their `FEED_WHY_NAMES`).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { ItemType, ObjectDescriptionFlag } from '@ac/shared';
import { FEED_WHY_NAMES } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { PART_HIDDEN_KEY, PART_TRANSLUCENCY_Q_KEY, PART_UNDRAWN_KEY } from '../packages/renderer/src/models/ObjectTranslucency.ts';
import { PART_SCRIPT_MATERIAL_KEY } from '../packages/renderer/src/models/PartMaterialState.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

interface Group { wcid: number | null; name: string; why: string; kind: string; detail: string; n: number; sampleGuid: number; samples?: unknown[] }

/** The page task: trace the feed for `frames` real frames, then read every object's last reason. No backtick may appear in this string. */
const probeJs = (frames: number, inject: boolean): string => `(async () => {
  const ac = window.__ac, h = ac && ac.acgl2, dbg = window.acDebug;
  if (!h) return { ok: false, why: 'no acgl2 handle' };
  const next = () => new Promise((res) => requestAnimationFrame(() => res()));
  dbg.setAcgl2(true);
  for (let i = 0; i < 40; i++) await next();
  if (!h.enabled) return { ok: false, why: 'acgl2 is not enabled after 40 frames' };
  const feed = typeof h.objectFeed === 'function' ? h.objectFeed() : null;
  if (!feed || typeof feed.traceWhy !== 'function') return { ok: false, why: 'the host exposes no object feed' };
  feed.traceWhy(true);
  try {
    for (let i = 0; i < ${frames}; i++) await next();
    const names = ${JSON.stringify(FEED_WHY_NAMES)};
    const all = ac.serverObjectManager.getAllObjects();
    const groups = new Map();
    const F = ${JSON.stringify({ player: ObjectDescriptionFlag.Player, attackable: ObjectDescriptionFlag.Attackable, other: ObjectDescriptionFlag.Door | ObjectDescriptionFlag.Portal | ObjectDescriptionFlag.LifeStone | ObjectDescriptionFlag.Corpse | ObjectDescriptionFlag.BindStone, creature: ItemType.Creature })};
    const K = ${JSON.stringify({ script: PART_SCRIPT_MATERIAL_KEY, hidden: PART_HIDDEN_KEY, tq: PART_TRANSLUCENCY_Q_KEY, undrawn: PART_UNDRAWN_KEY })};
    const kindOf = (o) => {
      const f = o.objectDescFlags | 0, t = o.itemType | 0;
      if (f & F.player) return 'player';
      if (t & F.creature) return (f & F.attackable) ? 'creature' : 'npc';
      return (f & F.other) ? 'other' : 'item';
    };
    const partDetail = (mesh) => {
      const out = new Set(); let t0 = null;
      for (const part of mesh ? mesh.children : []) {
        if (!part.name.startsWith('part_')) continue;
        const ud = part.userData;
        if (ud[K.script] !== undefined) out.add('script-material');
        const hidden = ud[K.hidden] === true;
        const pt = hidden ? 1000000 : (typeof ud[K.tq] === 'number' ? ud[K.tq] : 0);
        if (t0 === null) t0 = pt; else if (pt !== t0) out.add('part-translucency-differs');
        for (const k of part.children) if (k.userData[K.undrawn] === true && !hidden) out.add('part-undrawn');
      }
      return Array.from(out).sort().join('+') || 'none';
    };
    for (const [guid, o] of all) {
      const w = feed.whyOf(guid);
      const why = w < 0 ? (o.wielderId ? 'wielded' : (o.mesh ? 'unseen' : 'no-mesh')) : names[w];
      const wcid = typeof o.weenieClassId === 'number' ? o.weenieClassId : null;
      const name = String(o.name || '');
      const kind = kindOf(o);
      const detail = why === 'part-state' ? partDetail(o.mesh) : '';
      const key = wcid + '|' + why + '|' + kind + '|' + detail;
      const g = groups.get(key) || { wcid, name, why, kind, detail, n: 0, sampleGuid: guid };
      g.n++; groups.set(key, g);
      if (why === 'not-filed' && g.n <= 3 && o.mesh) {
        const m = o.mesh, p = m.position;
        const e = (g.samples = g.samples || []);
        e.push({ guid, pos: [p.x, p.y, p.z], scale: m.scale.x, cell: m.userData.objCellId === undefined ? null : m.userData.objCellId, setupId: o.setupId });
      }
    }
    const inst = typeof h.debugInstance === 'function' ? h.debugInstance() : null;
    const dyn = inst && inst.world && inst.world.dyn ? inst.world.dyn : null;
    const dynStats = dyn ? JSON.parse(JSON.stringify(dyn.stats)) : null;
    // --inject: put real per-part state on the first two drawn creatures / NPCs / players (the flags the host's writers leave on the part nodes), and read what the layer holds for them.
    let injected = null;
    if (${inject}) {
      if (ac.acgl2 && ac.acgl2.knobs && ac.acgl2.knobs.objects) ac.acgl2.knobs.objects.partWatch = false; // the feed re-reads the flags every frame, so a direct write is seen
      const cands = [];
      for (const [guid, o] of all) { const k = kindOf(o); if ((k === 'creature' || k === 'npc' || k === 'player') && feed.whyOf(guid) === 0 && o.mesh) { cands.push([guid, o]); if (cands.length >= 2) break; } }
      const part = (o, i) => o.mesh.children.find((c) => c.name === 'part_' + i);
      cands.forEach(([, o], n) => {
        const p0 = part(o, 0), p1 = part(o, 1), p2 = part(o, 2);
        if (n === 0) { if (p1) p1.userData[K.tq] = 500000; if (p2) p2.userData[K.hidden] = true; }
        else { if (p0) p0.userData[K.script] = { luminous: 0.8 }; if (p1) p1.userData[K.tq] = 250000; }
      });
      for (let i = 0; i < 8; i++) await next();
      injected = cands.map(([guid, o]) => {
        const hh = feed.handleOf(guid), w = feed.whyOf(guid);
        const dd = dyn;
        return { guid, name: String(o.name || ''), kind: kindOf(o), why: names[w], drawn: feed.isDrawn(guid), t1: dd ? dd.partTranslucencyOf(hh, 1) : null, t2: dd ? dd.partTranslucencyOf(hh, 2) : null, l0: dd ? dd.partLuminosityOf(hh, 0) : null };
      });
    }
    return { ok: true, injected, dynStats, groups: Array.from(groups.values()), declined: feed.counts.declined, names, tracked: feed.counts.tracked, drawn: feed.counts.drawn, objects: all.size };
  } finally { feed.traceWhy(false); }
})()`;

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'a9b4-census');
  const label = arg('label', `reject-${scenarioName}`);
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const frames = Number(arg('frames', '30'));
  const inject = process.argv.includes('--inject');
  const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[reject-probe] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[reject-probe] acgl2 not built'); return 3; }
      const r = await page.evaluate(probeJs(frames, inject)) as { injected?: unknown[]; ok: boolean; why?: string; groups?: Group[]; declined?: number[]; names?: string[]; tracked?: number; drawn?: number; objects?: number };
      if (!r.ok) { log(`[reject-probe] ${r.why}`); return 3; }
      const groups = (r.groups ?? []).sort((a, b) => b.n - a.n);
      console.log(`## ${scenarioName}: ${r.objects} server objects, feed tracked ${r.tracked}, drawn ${r.drawn}`);
      console.log('| wcid | name | kind | reason | detail | objects |\n|---|---|---|---|---|---|');
      for (const g of groups) console.log(`| ${g.wcid} | ${g.name} | ${g.kind} | ${g.why} | ${g.detail} | ${g.n} |${g.samples ? ' ' + JSON.stringify(g.samples) : ''}`);
      const byKind = new Map<string, number>();
      for (const g of groups) byKind.set(`${g.kind} / ${g.why}${g.detail ? ' / ' + g.detail : ''}`, (byKind.get(`${g.kind} / ${g.why}${g.detail ? ' / ' + g.detail : ''}`) ?? 0) + g.n);
      console.log('kind / reason totals:');
      for (const [k, n] of Array.from(byKind.entries()).sort()) console.log(`  ${k}: ${n}`);
      if (r.injected) { console.log('injected per-part state (expect why=drawn, isDrawn=true, the creature never absent):'); for (const e of r.injected) console.log('  ' + JSON.stringify(e)); }
      console.log(`dynamic band stats: ${JSON.stringify((r as { dynStats?: unknown }).dynStats)}`);
      console.log(`declined tally (last frame) by reason: ${(r.names ?? []).map((n, i) => [n, (r.declined ?? [])[i] ?? 0] as const).filter((_e, i) => i > 0).map(([n, c]) => `${n}=${c}`).join(' ')}`);
      const dir = join(runsDir, label);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'feed-reject.json'), JSON.stringify({ scenario: scenarioName, at: new Date().toISOString(), frames, ...r }) + '\n');
      return 0;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[reject-probe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});

/**
 * buff-burst-probe - what a burst of buffs costs the main thread, landing and expiring.
 *
 * Spawns the Shard of First Light (wcid 1000240: about 60 instant self buffs in one use), uses it, and records every long task, Long
 * Animation Frame and a CPU profile while its messages arrive. The expiry is replayed: the shard's buffs run out together after their
 * full duration, so the probe delivers what ACE sends then (EnchantmentManager.Remove: MagicRemoveEnchantment + the SpellExpire Sound,
 * one pair per buff, in one heartbeat) the way the network worker does: one posted message per connection event (NetWorkerClient.receive),
 * so frames can run in between as they do for a player. The landing is replayed the same way from the events recorded during the real use.
 * Each panel state in --panels (none, effects, skills) is one round: land then expire.
 *
 *   sim submit --class exclusive --no-page --budget 15m --source worktree:<abs path> --repo dreamweave-web --label buff-burst \
 *     --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh npx tsx tools/buff-burst-probe.ts --tag base
 *
 * Options: [--panels none,effects,skills] [--real-panel none] [--reps 3] [--throttle 1] [--settle-ms 12000] [--tag name] [--profiles] (keep each round's last .cpuprofile). Needs a Developer account (`@create`).
 * Writes runs-acgl2/buff-burst/<tag>.json. Exit 3: the shard did not appear or its use brought no buffs. Exit 4: the
 * effects window did not follow the burst.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, gameUrl, sessionArgs } from './lib/game-session.ts';
import { formatRenderer, readRenderer } from './lib/perf-renderer.ts';

const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(`--${n}`); return i > -1 ? args[i + 1] : undefined; };
const PANELS = (arg('panels') ?? 'none,effects,skills').split(',');
const REPS = Number(arg('reps') ?? 3), THROTTLE = Number(arg('throttle') ?? 1), SETTLE_MS = Number(arg('settle-ms') ?? 12000);
const TAG = arg('tag') ?? 'run', KEEP = args.includes('--profiles');
const WCID = 1000240, NAME = 'Shard of First Light', WINDOW_MS = 2500;
/** Sound.SpellExpire (@ac/shared Sound). */
const SPELL_EXPIRE_SOUND = 0x96;

const { browser, page } = await enterWorld({ ...sessionArgs(), role: 'perf', needsStaff: true, url: gameUrl({ role: 'perf', params: [['fastboot', '0'], ['debug', '1'], ['diag', '1']] }) });
const finish = async (code: number): Promise<never> => { await browser.close().catch(() => {}); process.exit(code); };
const chatTail = () => page.evaluate(`[...document.querySelectorAll('[data-chat-text]')].slice(-8).map((e) => e.dataset.chatText)`);
const renderer = await readRenderer(page).catch(() => null);
console.log(`[buff-burst] in world; renderer ${renderer ? formatRenderer(renderer) : 'unknown'}`);
await adminCommand(page, `@create ${WCID}`);
await page.waitForTimeout(SETTLE_MS);

const guid = await page.evaluate(`(() => { for (const o of window.__ac.serverObjectManager.getAllObjects().values()) if (o.name === ${JSON.stringify(NAME)}) return o.guid >>> 0; return 0; })()`) as number;
if (!guid) { console.error(`[buff-burst] no ${NAME} appeared; chat: ${JSON.stringify(await chatTail())}`); await finish(3); }

await page.evaluate(`(() => {
  window.__lt = []; window.__loaf = []; window.__gaps = []; window.__rx = null; window.__rxMs = 0;
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ start: e.startTime, dur: e.duration }); }).observe({ type: 'longtask' });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__loaf.push({ start: e.startTime, dur: e.duration, forced: (e.scripts || []).reduce((s, x) => s + (x.forcedStyleAndLayoutDuration || 0), 0) }); }).observe({ type: 'long-animation-frame' });
  let last = 0; requestAnimationFrame(function tick(t) { if (last) window.__gaps.push({ t: last, d: t - last }); last = t; requestAnimationFrame(tick); });
  const c = window.__aceConnection, receive = c.receive.bind(c), busy = (reply) => { const t = performance.now(); receive(reply); window.__rxMs += performance.now() - t; };
  c.receive = (reply) => { if (window.__rx && reply.t === 'event') window.__rx.push(reply.event); busy(reply); };
  const ch = new MessageChannel(); let done = null;
  ch.port1.onmessage = (ev) => { if (ev.data === 'end') { const d = done; done = null; d(); return; } busy({ t: 'event', event: ev.data, snap: { ...c.snap, diag: undefined } }); };
  /** Deliver the events one task each; resolves when the last has been handled. */
  window.__feed = (events) => new Promise((ok) => { window.__rxMs = 0; const at = performance.now(); done = () => ok({ at, ms: performance.now() - at, handlerMs: window.__rxMs }); for (const e of events) ch.port2.postMessage(e); ch.port2.postMessage('end'); });
  const words = (...w) => { const b = new Uint8Array(w.length * 4), v = new DataView(b.buffer); w.forEach((x, i) => v.setUint32(i * 4, x >>> 0, true)); return b; };
  window.__expiry = (list) => { const self = window.__ac.charGuid >>> 0, out = [], f = new DataView(new ArrayBuffer(4)); f.setFloat32(0, 1, true); const one = f.getUint32(0, true);
    for (const e of list) {
      const ev = { type: 'event', opcode: 0xf7b0, objectGuid: self, sequence: 0, eventType: 0x02c3, payload: words((e.spellId & 0xffff) | (e.layer << 16)) };
      out.push({ type: 'gameEvent', data: ev }, { type: 'message', data: ev }, { type: 'message', data: { type: 'direct', opcode: 0xf750, payload: words(self, ${SPELL_EXPIRE_SOUND}, one) } });
    } return out; };
})()`);

/** Exactly this panel open. The client restores the panels left open at the last login, so "none" has to be made, not assumed. */
const setPanel = (panel: string) => page.evaluate(`(() => { const ui = window.__ac.gameUI, want = ${JSON.stringify(panel)};
  if (ui.isEffectsPanelVisible('positive') !== (want === 'effects')) ui.togglePositiveEffectsPanel();
  if (ui.isEffectsPanelVisible('negative')) ui.toggleNegativeEffectsPanel();
  if (want === 'skills') ui.charPanelTab = 'skills';
  if (ui.charPanelVisible !== (want === 'skills')) ui.toggleCharPanel();
  if (ui.inventoryVisible) ui.toggleInventory();
  return { effects: ui.isEffectsPanelVisible('positive'), skills: ui.charPanelVisible, inventory: ui.inventoryVisible }; })()`);
const REAL_PANEL = arg('real-panel') ?? 'none';
console.log(`[buff-burst] real use with panel ${REAL_PANEL}: ${JSON.stringify(await setPanel(REAL_PANEL))}`);
await page.waitForTimeout(1000);

// The real use.
await page.evaluate('window.__rx = []; window.__rxMs = 0; window.__ltMark = performance.now()');
await page.evaluate(`window.__ac.useObject(${guid})`);
await page.waitForTimeout(6000);
const real = await page.evaluate(`(() => { const rx = window.__rx; window.__rx = null; const ops = {};
  for (const e of rx) { const m = e.data; if (e.type !== 'message' || !m) continue; const k = m.type === 'event' ? 'ev:' + m.eventType.toString(16) : (m.opcode || 0).toString(16); ops[k] = (ops[k] || 0) + 1; }
  // The landing's own messages: MagicUpdateEnchantment, the "cast X on you" chat line and the PlayEffect script.
  window.__land = rx.filter((e) => { const m = e.data; return m && ((m.type === 'event' && m.eventType === 0x02c2) || (e.type === 'message' && (m.opcode === 0xf7e0 || m.opcode === 0xf755))); });
  const reg = window.__ac.playerState.enchantments.getRegistryEntries(), buffs = reg.filter((e) => (e.casterGuid >>> 0) === ${guid});
  window.__buffs = buffs.map((e) => ({ spellId: e.spellId, layer: e.layer }));
  const m = window.__ltMark; return { ops, handlerMs: window.__rxMs, buffs: buffs.length, registry: reg.length,
    longTasks: window.__lt.filter((e) => e.start >= m).map((e) => Math.round(e.dur)), loaf: window.__loaf.filter((e) => e.start >= m), worstGap: Math.max(0, ...window.__gaps.filter((g) => g.t >= m).map((g) => g.d)) }; })()`) as { ops: Record<string, number>; handlerMs: number; buffs: number; registry: number; longTasks: number[]; loaf: unknown[]; worstGap: number };
console.log(`[buff-burst] real use, panel ${REAL_PANEL}: ${real.buffs} shard buffs (registry ${real.registry}), handlers ${real.handlerMs.toFixed(0)} ms, long tasks ${JSON.stringify(real.longTasks)}, worst frame gap ${real.worstGap.toFixed(0)} ms, messages ${JSON.stringify(real.ops)}`);
if (real.buffs < 20) { console.error(`[buff-burst] the use brought ${real.buffs} buffs; chat: ${JSON.stringify(await chatTail())}`); await finish(3); }

const cdp = await page.context().newCDPSession(page);
await cdp.send('Profiler.enable');
await cdp.send('Profiler.setSamplingInterval', { interval: 250 });
if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });

type ProfileNode = { id: number; children?: number[]; callFrame: { functionName: string; url: string; lineNumber: number } };
type Kind = 'land' | 'expire';
interface Row { panel: string; kind: Kind; ms: number[]; handlerMs: number[]; gapsOver25: number[]; worstGap: number[]; longest: number[]; forced: number[]; incl: Array<[string, number]>; self: Array<[string, number]> }
/** The window each round is judged over: from the first event on, long enough for work the handlers put off to a later frame. */
const JUDGE_MS = 1500;
/** Profile labels whose subtree is the buffs' work. */
const OWN_WORK = /^(busy|receive|drain|onSessionEvent|handleMessage|flushStatRefresh|flushEffectsWindows|flushChatBurst) /;
const DIR = resolve(REPO, 'runs-acgl2', 'buff-burst');
mkdirSync(DIR, { recursive: true });
const LAND = 'window.__feed(window.__land)', EXPIRE = 'window.__feed(window.__expiry(window.__buffs))';

async function measure(panel: string, kind: Kind): Promise<Row> {
  const row: Row = { panel, kind, ms: [], handlerMs: [], gapsOver25: [], worstGap: [], longest: [], forced: [], incl: [], self: [] };
  const incl = new Map<string, number>(), self = new Map<string, number>();
  for (let r = 0; r < REPS; r++) {
    // Put the other state in place first, unmeasured.
    await page.evaluate(kind === 'land' ? EXPIRE : LAND);
    await page.waitForTimeout(1500);
    await cdp.send('Profiler.start');
    const f = await page.evaluate(kind === 'land' ? LAND : EXPIRE) as { at: number; ms: number; handlerMs: number };
    await page.waitForTimeout(WINDOW_MS);
    const { profile } = await cdp.send('Profiler.stop') as unknown as { profile: { nodes: ProfileNode[]; samples: number[]; timeDeltas: number[] } };
    const m = await page.evaluate(`(() => { const a = ${f.at}, z = a + ${JUDGE_MS}, inside = (s, d) => s + d >= a && s <= z; const g = window.__gaps.filter((x) => inside(x.t, x.d)), l = window.__lt.filter((x) => inside(x.start, x.dur)), o = window.__loaf.filter((x) => inside(x.start, x.dur));
      return { over: g.filter((x) => x.d > 25).length, gap: Math.max(0, ...g.map((x) => x.d)), lt: Math.max(0, ...l.map((x) => x.dur)), forced: o.reduce((s, x) => s + x.forced, 0) }; })()`) as { over: number; gap: number; lt: number; forced: number };
    row.ms.push(f.ms); row.handlerMs.push(f.handlerMs); row.gapsOver25.push(m.over); row.worstGap.push(m.gap); row.longest.push(m.lt); row.forced.push(m.forced);
    if (r === REPS - 1 && KEEP) writeFileSync(resolve(DIR, `${TAG}-${panel}-${kind}.cpuprofile`), JSON.stringify(profile));
    const byId = new Map(profile.nodes.map((n) => [n.id, n])), parent = new Map<number, number>();
    for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
    const label = (id: number) => { const c = byId.get(id)!.callFrame; return `${c.functionName || '(anon)'} ${c.url.replace(/^.*\/(packages|src|deps)\//, '$1/').replace(/\?.*$/, '')}:${c.lineNumber + 1}`; };
    profile.samples.forEach((leaf, i) => {
      const dt = (profile.timeDeltas[i + 1] ?? 250) / 1000 / REPS;
      const chain: string[] = [];
      for (let id: number | undefined = leaf; id !== undefined; id = parent.get(id)) chain.push(label(id));
      // The buffs' own work: the event handlers, and the frame step's flush of what they put off. The rest of the frame is the client's normal work.
      if (!chain.some((l) => OWN_WORK.test(l))) return;
      self.set(chain[0]!, (self.get(chain[0]!) ?? 0) + dt);
      for (const l of new Set(chain)) incl.set(l, (incl.get(l) ?? 0) + dt);
    });
  }
  row.incl = [...incl].sort((a, b) => b[1] - a[1]).slice(0, 60);
  row.self = [...self].sort((a, b) => b[1] - a[1]).slice(0, 30);
  return row;
}

const rows: Row[] = [];
const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0;
for (const panel of PANELS) {
  await setPanel(panel);
  await page.waitForTimeout(500);
  for (const kind of ['land', 'expire'] as const) {
    const row = await measure(panel, kind);
    rows.push(row);
    if (panel === 'effects') {
      // The window must have followed the burst: a repaint that never comes would measure as a very fast one.
      // What it shows must be what a full rebuild shows (other buffs in force included).
      const [shown, want] = await page.evaluate(`(() => {
        const ids = () => [...document.querySelectorAll('[data-effects-panel="positive"] [data-effects-row]')].map((r) => r.dataset.effectsRow).join();
        const shown = ids(); window.__ac.gameUI.refreshEffectsWindows(); return [shown, ids()]; })()`) as [string, string];
      if (shown !== want) { console.error(`[buff-burst] the effects window did not follow the ${kind}: shows ${shown || 'nothing'}, should show ${want || 'nothing'}`); await finish(4); }
    }
    console.log(`\n[buff-burst] panel ${panel} ${kind}: handlers ${med(row.handlerMs).toFixed(0)} ms (${row.handlerMs.map((x) => x.toFixed(0)).join(', ')}) spread over ${med(row.ms).toFixed(0)} ms, frames over 25 ms ${med(row.gapsOver25)}, worst frame gap ${med(row.worstGap).toFixed(0)} ms, longest task ${med(row.longest).toFixed(0)} ms, forced layout ${med(row.forced).toFixed(0)} ms`);
    console.log('  inclusive:');
    for (const [k, v] of row.incl.slice(0, 40)) console.log(`  ${v.toFixed(1).padStart(7)} ms  ${k}`);
    console.log('  self:');
    for (const [k, v] of row.self.slice(0, 16)) console.log(`  ${v.toFixed(1).padStart(7)} ms  ${k}`);
  }
}
writeFileSync(resolve(DIR, `${TAG}.json`), JSON.stringify({ at: new Date().toISOString(), renderer, throttle: THROTTLE, reps: REPS, real, rows }, null, 1) + '\n');
await setPanel('none');
await finish(0);

/**
 * acgl2-live-views: the live "records move what acgl2 draws" check (debug build). It boots a scenario, then reads the host's object records (`__ac.serverObjectManager.records`)
 * and captures acgl2's frame at four moments, printing one verdict line per stage:
 *
 *   CREATURES  creatures' and players' records are read twice a few seconds apart; they are fed, and none that moved or turned is missing from the feed (the moved and turned counts are printed)
 *   WALK       the local player's record moves while a forward key is held
 *   TURN       the local player's record turns while a turn key is held
 *   PARTS      (C1a-2) every object's record part slots equal the part flags on its three nodes (the mirror the part writers keep): a live slot per `part_N` child, and its hidden bit,
 *              translucency, undrawn mesh and script luminosity / diffuse agree; read before and after the walk / turn / head stages. The count of parts in a non-default state is printed
 *              (a scene with none proves only that the slots exist and are default)
 *   HELD       (C1b-1) the PARTS read also covers held copies: every `wielded_<n>` copy hanging on an object's (or the player's) part nodes has exactly one record on its holder's
 *              `held` list (guid, location), and that record's part slots equal the copy's own part flags. `--wield-wcid N --wield-name NAME` puts an item in the local player's hand
 *              first (`@ci`, then the retail auto-wield), `--spawn-wielder N` creates a creature that wields something (`@create`); after the stages the item is unwielded
 *              (its copy and record go, no mismatch) and wielded again. Printed: copies on the player and on others; the PARTS verdict requires a copy when a wield was asked for.
 *   HELDEMIT   (C1b-3d-2) with a wield or a spawned wielder: a root emitter and a part-0 emitter are started on every held copy (the copy's record is the script anchor). Each emitter's frame
 *              source is the record's (`parentKind` record), the root emitter sits at the copy record's pose (< 0.1 mm), the part emitter at the copy record's part 0 frame (< 1 mm), and
 *              the copy record's pose is within 0.6 m of the holder RECORD's hand part frame (the holder's part nodes are not posed any more). Printed per copy.
 *   FADE       zoomed into the head the viewer fade reads 1000000 and acgl2 does not draw the player; backing off, it returns to 0 (the intermediate levels a wall
 *              gives the boom are sampled and printed, not asserted: the scenario need not stand beside a wall)
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-views.ts --scenario eastham-square --label c1a1-views --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/views.json` and `views-*.png`. Exit 0 when every asserted stage passed, 4 when one failed, 3 when the page did not load or has no acgl2.
 * Keys and zoom go through `__ac.cameraController` (the PerfPage seam has only `evaluate`; the controller's own listeners are on document.body and a DOM event sent to the window never reaches them). Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS, READ_JS } from './lib/acgl2-live-read.ts';

/** Page task: the records of up to `max` other objects and the local player's, as plain numbers. */
const RECORDS_JS = (max: number): string => `(() => {
  const ac = window.__ac, som = ac && ac.serverObjectManager, feed = ac && ac.acgl2 && typeof ac.acgl2.objectFeed === 'function' ? ac.acgl2.objectFeed() : null;
  if (!som || !som.records) return null;
  // parts: a checksum of the record's part slots (C1b-3c: the animation writes them, acgl2 draws from them), so two reads tell whether the creature's pose moved.
  const sig = (r) => { let t = 0; for (let i = 0, n = r.partCount * 3; i < n; i++) t += r.partPos[i] * (1 + (i % 7)); for (let i = 0, n = r.partCount * 4; i < n; i++) t += r.partQuat[i] * (2 + (i % 5)); return Math.round(t * 1e6) / 1e6; };
  const fix = (r) => ({ pos: [r.pos[0], r.pos[1], r.pos[2]], quat: [r.quat[0], r.quat[1], r.quat[2], r.quat[3]], drawn: r.drawn, fadeQ: r.viewerFadeQ, parts: sig(r) });
  const others = [];
  for (const [guid, o] of som.getAllObjects()) {
    if (others.length >= ${max}) break;
    if (!o.record || o.wielderId || (o.itemType & 16) === 0) continue; // creatures and players only
    others.push(Object.assign({ guid, fed: feed && typeof feed.isDrawn === 'function' ? !!feed.isDrawn(guid) : null }, fix(o.record)));
  }
  const pm = ac.playerModel;
  return { self: fix(som.records.self), selfModelVisible: pm ? pm.visible : null, others };
})()`;

/** Page task: for every object with a mesh and a record, and the local player, compare the record's part slots with the part flags on the three nodes. */
const PARTS_JS = `(() => {
  const ac = window.__ac, som = ac && ac.serverObjectManager;
  if (!som || !som.records) return null;
  const out = { objects: 0, parts: 0, nonDefault: 0, mismatches: 0, first: null, held: 0, selfHeld: 0, otherHeld: 0 };
  const bad = (what, guid, i, rec, node) => { out.mismatches++; if (!out.first) out.first = { what, guid, part: i, rec, node }; };
  const check = (guid, root, rec) => {
    if (!root || !rec) return;
    out.objects++;
    const seen = new Set();
    for (const part of root.children) {
      const m = /^part_(\\d+)$/.exec(part.name);
      if (!m) continue;
      const i = +m[1]; seen.add(i);
      const ud = part.userData;
      const hidden = ud.acPartHidden === true, q = typeof ud.acPartTranslucencyQ === 'number' ? ud.acPartTranslucencyQ : 0;
      const sm = ud.acScriptPartMaterial;
      const lum = sm && typeof sm.luminous === 'number' ? Math.fround(sm.luminous) : NaN, dif = sm && typeof sm.diffuse === 'number' ? Math.fround(sm.diffuse) : NaN;
      let undrawn = false; for (const k of part.children) if (k.userData.acPartUndrawn === true) { undrawn = true; break; }
      out.parts++;
      if (hidden || q !== 0 || undrawn || !Number.isNaN(lum) || !Number.isNaN(dif)) out.nonDefault++;
      if (i >= rec.partCount || rec.partLive[i] !== 1) { bad('slot-not-live', guid, i, rec.partCount, null); continue; }
      if ((rec.partHidden[i] === 1) !== hidden) bad('hidden', guid, i, rec.partHidden[i], hidden);
      if (rec.translucencyQ[i] !== q) bad('translucency', guid, i, rec.translucencyQ[i], q);
      if ((rec.undrawnKids[i] === 1) !== undrawn) bad('undrawn', guid, i, rec.undrawnKids[i], undrawn);
      const same = (a, b) => (Number.isNaN(a) && Number.isNaN(b)) || a === b;
      if (!same(rec.luminous[i], lum)) bad('luminous', guid, i, rec.luminous[i], lum);
      if (!same(rec.diffuse[i], dif)) bad('diffuse', guid, i, rec.diffuse[i], dif);
    }
    for (let i = 0; i < rec.partCount; i++) if (rec.partLive[i] === 1 && !seen.has(i)) bad('slot-without-node', guid, i, 1, null);
  };
  // C1b-1: the copies on a root's parts against the root's record list: one record per copy (by item guid and location), and its slots against the copy's own part flags.
  const heldOf = (guid, root, rec, self) => {
    const nodes = [];
    for (const part of root.children) {
      if (!/^part_\\d+$/.test(part.name)) continue;
      for (const k of part.children) if (/^wielded_\\d+$/.test(k.name) && typeof k.userData.wieldedGuid === 'number') nodes.push(k);
    }
    out.held += nodes.length; if (self) out.selfHeld += nodes.length; else out.otherHeld += nodes.length;
    if (rec.held.length !== nodes.length) bad('held-count', guid, -1, rec.held.length, nodes.length);
    for (const n of nodes) {
      const loc = +n.name.slice(8), g = n.userData.wieldedGuid;
      const r = rec.held.find((x) => x.heldGuid === g && x.heldLoc === loc);
      if (!r) { bad('held-missing', guid, loc, 0, g); continue; }
      check(guid + ':held:' + g, n, r);
    }
  };
  for (const [guid, o] of som.getAllObjects()) if (o.mesh && o.record && !o.wielderId) { check(guid, o.mesh, o.record); heldOf(guid, o.mesh, o.record, false); }
  if (ac.playerModel) { check('self', ac.playerModel, som.records.self); heldOf('self', ac.playerModel, som.records.self, true); }
  return out;
})()`;

/**
 * Page task (C1b-3d-2, HELDEMIT): start a root emitter and a part-0 emitter on every held copy (the copy's RECORD is the script anchor), or read them. A copy's emitters follow the pose the host
 * composes from records; the read compares the emitter's frame with the copy's record, with the copy node's three world position (the old read, until the copy tree goes) and with the holder's
 * hand part node (the part the copy hangs on). Positions in metres. \`stop\` ends the probe's emitters.
 */
const HELDEMIT_JS = (mode: 'start' | 'read' | 'stop'): string => `(() => {
  const ac = window.__ac, som = ac && ac.serverObjectManager, player = ac && ac.physicsScriptPlayer;
  if (!som || !player) return null;
  const V = () => new (ac.playerModel.position.constructor)();
  const out = [];
  const one = (label, root, rec) => {
    for (const r of rec.held) {
      let node = null;
      for (const part of root.children) for (const k of part.children) if (/^wielded_/.test(k.name) && k.userData.wieldedGuid === r.heldGuid) node = k;
      if (!node) continue;
      if ('${mode}' === 'start') {
        for (const pi of [0xFFFFFFFF, 0]) player.play({ id: 0x33000001, steps: [{ startTime: 0, hook: { hookType: 13, direction: 0, emitterInfoId: 0x320002cd, partIndex: pi, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 0 } }] }, r);
        continue;
      }
      if ('${mode}' === 'stop') { player.stopForAnchor(r); continue; }
      const systems = [...(player.objectSystems.get(r) || [])].filter((s) => !s.isDone && !s.isDisposed);
      // C1b-3c: the holder's part nodes are not posed, so the hand is the holder's posed part frame (som.partFramesOf, what the host composes the copy from) under the holder RECORD's root pose.
      const hp = { x: 0, y: 0, z: 0 }, pn = /^part_(\\d+)$/.exec(node.parent.name);
      const hf = pn ? som.partFramesOf(rec === som.records.self ? som.localPlayerGuid : rec.guid) : null, hfi = hf && pn ? hf[Number(pn[1])] : null;
      if (hfi) {
        const sc = rec.objScale, x = hfi.origin.x * sc, y = hfi.origin.z * sc, z = hfi.origin.y * sc, qx = rec.quat[0], qy = rec.quat[1], qz = rec.quat[2], qw = rec.quat[3];
        const ix = qw * x + qy * z - qz * y, iy = qw * y + qz * x - qx * z, iz = qw * z + qx * y - qy * x, iw = -qx * x - qy * y - qz * z;
        hp.x = ix * qw + iw * -qx + iy * -qz - iz * -qy + rec.pos[0]; hp.y = iy * qw + iw * -qy + iz * -qx - ix * -qz + rec.pos[1]; hp.z = iz * qw + iw * -qz + ix * -qy - iy * -qx + rec.pos[2];
      }
      const hand = [hp.x, hp.y, hp.z];
      const c0 = { x: 0, y: 0, z: 0 }; r.partWorldFrameInto(0, c0, { x: 0, y: 0, z: 0, w: 1 });
      const d = (a, b) => Math.hypot(a.x - b[0], a.y - b[1], a.z - b[2]);
      const frames = systems.map((s) => { const p = { x: 0, y: 0, z: 0 }, q = { x: 0, y: 0, z: 0, w: 1 }; const ok = s.frameSource.getFrame(p, q); return { kind: s.parentKind, ok, p }; });
      out.push({
        holder: label, item: r.heldGuid, loc: r.heldLoc, recPos: [r.pos[0], r.pos[1], r.pos[2]], stamp: r.partFrameStamp, want: r.wantPartFrames, emitters: frames.length,
        kinds: frames.map((f) => f.kind), alive: frames.every((f) => f.ok),
        // the first emitter started is the root emitter (copy root = the record's pos), the second the part-0 emitter (the copy's part_0 node, the old read)
        emitterToRecord: frames.length > 0 ? d(frames[0].p, [r.pos[0], r.pos[1], r.pos[2]]) : -1,
        partEmitterToPartNode: frames.length > 1 ? d(frames[1].p, [c0.x, c0.y, c0.z]) : -1,
        recordToHandPart: d({ x: hand[0], y: hand[1], z: hand[2] }, [r.pos[0], r.pos[1], r.pos[2]]),
      });
    }
  };
  for (const [guid, o] of som.getAllObjects()) if (o.mesh && o.record && !o.wielderId) one('obj:' + guid, o.mesh, o.record);
  if (ac.playerModel) one('self', ac.playerModel, som.records.self);
  return out;
})()`;

/** Page task: a key's down or up through the camera controller (`__ac.cameraController`, the debug seam the agent API uses too), which owns the movement keys. */
const KEY_JS = (code: string, _key: string, down: boolean): string => `(() => {
  const c = window.__ac.cameraController;
  if (${down}) c.simulateKeyDown('${code}'); else c.simulateKeyUp('${code}');
})()`;

/** Page task: `n` zoom notches on the camera controller (negative zooms in, until the head view). */
const WHEEL_JS = (notches: number): string => `(() => { window.__ac.cameraController.zoomBy(${notches}); })()`;

/** Page task: the First Person Camera action (CameraManager::OnAction 0x3a); zooming out (WHEEL_JS) leaves the head again. */
const ENTER_HEAD_JS = `(() => { window.__ac.cameraController.enterHead(); })()`;

interface Rec { pos: number[]; quat: number[]; drawn: boolean; fadeQ: number; parts: number }
interface Reading { self: Rec; selfModelVisible: boolean | null; others: Array<Rec & { guid: number; fed: boolean | null }> }

const dist = (a: number[], b: number[]): number => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
const turned = (a: number[], b: number[]): number => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!, a[3]! - b[3]!);

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'acgl2-views');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const verdicts: Record<string, { ok: boolean; note: string }> = {};
    const shot = async (name: string): Promise<boolean> => {
      const cap = await page.evaluate(CAPTURE_LIT_JS(20)) as { url: string | null; lit: number };
      const ok = typeof cap.url === 'string' && cap.url.startsWith('data:image/png;base64,');
      if (ok) writeFileSync(join(dir, `views-${name}.png`), Buffer.from((cap.url as string).slice(22), 'base64'));
      return ok;
    };
    const read = async (): Promise<Reading> => {
      const r = await page.evaluate(RECORDS_JS(40)) as Reading | null;
      if (!r) throw new Error('the page has no object records (an old build?)');
      return r;
    };
    const hold = async (code: string, key: string, ms: number): Promise<void> => {
      await page.evaluate(KEY_JS(code, key, true));
      await page.waitForTimeout(ms);
      await page.evaluate(KEY_JS(code, key, false));
    };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[views] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[views] the page has no acgl2 contract (a player build, or acgl2 did not install)'); return 3; }
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
        if (!built) await page.waitForTimeout(1000);
      }
      await page.waitForTimeout(8000);

      const partsRead = async (): Promise<{ objects: number; parts: number; nonDefault: number; mismatches: number; first: unknown; held: number; selfHeld: number; otherHeld: number } | null> => await page.evaluate(PARTS_JS) as never;
      // C1b-1: held copies for the PARTS read to cover (an item in the player's hand, a creature that wields one).
      const wieldWcid = flag('wield-wcid', ''), wieldName = flag('wield-name', ''), spawnWielder = flag('spawn-wielder', '');
      const chatLine = async (text: string): Promise<void> => { await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(text)})`); };
      const wieldCalls: unknown[] = [];
      const wieldNow = async (): Promise<void> => {
        wieldCalls.push(await page.evaluate(`window.acDebug.wieldByName(${JSON.stringify(wieldName)})`));
        await page.waitForTimeout(5000);
      };
      if (wieldWcid !== '' && wieldName !== '') {
        await chatLine(`@ci ${wieldWcid}`);
        await page.waitForTimeout(3500);
        await wieldNow();
      }
      if (spawnWielder !== '') { await chatLine(`@create ${spawnWielder}`); await page.waitForTimeout(6000); }
      const p0 = await partsRead();

      // HELDEMIT (C1b-3d-2): emitters on the held copies ride the pose composed from records.
      interface HeldEmit { holder: string; item: number; loc: number; stamp: number; want: number; emitters: number; kinds: string[]; alive: boolean; emitterToRecord: number; partEmitterToPartNode: number; recordToHandPart: number }
      await page.evaluate(HELDEMIT_JS('start'));
      await page.waitForTimeout(1500);
      await shot('held-emitters');
      const emit = (await page.evaluate(HELDEMIT_JS('read')) as HeldEmit[] | null) ?? [];
      await page.evaluate(HELDEMIT_JS('stop'));
      verdicts.HELDEMIT = {
        ok: (wieldWcid === '' && spawnWielder === '') || (emit.length > 0 && emit.every((e) => e.emitters === 2 && e.alive && e.kinds.every((k) => k === 'record') && e.stamp > 0 && e.emitterToRecord >= 0 && e.emitterToRecord < 1e-4 && e.partEmitterToPartNode >= 0 && e.partEmitterToPartNode < 1e-3 && e.recordToHandPart < 0.6)),
        note: `copies=${emit.length} ${emit.map((e) => `${e.holder}/item ${e.item} loc ${e.loc}: emitters=${e.emitters} kinds=${e.kinds.join('+')} rootEmitterToRecord=${e.emitterToRecord.toExponential(1)}m partEmitterToCopyRecordPart0=${e.partEmitterToPartNode.toExponential(1)}m recordToHandPart=${e.recordToHandPart.toFixed(3)}m`).join('; ')}`,
      };

      // CREATURES: two reads 4 s apart, with a frame captured at each.
      const a = await read();
      await shot('creatures-0');
      await page.waitForTimeout(4000);
      const b = await read();
      await shot('creatures-1');
      const byGuid = new Map(b.others.map((o) => [o.guid, o]));
      let moved = 0, spun = 0, both = 0, movedUnfed = 0, posed = 0;
      for (const o of a.others) {
        const n = byGuid.get(o.guid);
        if (!n) continue;
        const mv = dist(o.pos, n.pos) > 0.05, tn = turned(o.quat, n.quat) > 0.02;
        if (mv) moved++;
        if (o.parts !== n.parts) posed++; // the animation wrote new part frames into the record between the two reads
        if (tn) spun++;
        if ((mv || tn) && !(o.fed && n.fed)) movedUnfed++;
        if (o.fed && n.fed) both++;
      }
      // Whether any creature walks or turns in these 4 s depends on the scenario; the assertion is that creatures are fed and none that moved is left out of acgl2.
      verdicts.CREATURES = { ok: a.others.length > 0 && both > 0 && movedUnfed === 0, note: `creatures=${a.others.length} fedBothReads=${both} moved=${moved} turned=${spun} partsAnimated=${posed} movedButNotFed=${movedUnfed}` };

      // WALK and TURN: the local player's own record.
      const w0 = await read();
      await hold('KeyW', 'w', 1500);
      const w1 = await read();
      await shot('walk');
      const walked = dist(w0.self.pos, w1.self.pos);
      verdicts.WALK = { ok: walked > 0.5, note: `selfMoved=${walked.toFixed(2)}m` };
      const t0 = await read();
      await hold('KeyA', 'a', 1200);
      const t1 = await read();
      const spin = turned(t0.self.quat, t1.self.quat);
      verdicts.TURN = { ok: spin > 0.02, note: `selfQuatDelta=${spin.toFixed(3)}` };

      // FADE: into the head, then back out, then backing up (the boom shortens against a wall).
      const f0 = await read();
      await page.evaluate(ENTER_HEAD_JS);
      await page.waitForTimeout(1500);
      const fp = await read();
      await shot('firstperson');
      await page.evaluate(WHEEL_JS(60));
      await page.waitForTimeout(1500);
      const out = await read();
      await shot('thirdperson');
      const samples: number[] = [];
      await page.evaluate(KEY_JS('KeyS', 's', true));
      for (let i = 0; i < 12; i++) { await page.waitForTimeout(250); samples.push((await read()).self.fadeQ); }
      await page.evaluate(KEY_JS('KeyS', 's', false));
      await shot('backing');
      verdicts.FADE = {
        ok: f0.self.fadeQ === 0 && fp.self.fadeQ === 1000000 && fp.selfModelVisible === false && out.self.fadeQ === 0,
        note: `start=${f0.self.fadeQ} head=${fp.self.fadeQ} headModelVisible=${String(fp.selfModelVisible)} out=${out.self.fadeQ} backingSamples=[${samples.join(',')}]`,
      };

      // PARTS: the record's part slots against the nodes' flags, before the walk / turn / head stages and after them.
      const p1 = await partsRead();
      // The wield step: unwield (the copy and its record go), read, wield again, read.
      let heldNote = '';
      let heldOk = true;
      if (wieldWcid !== '' && wieldName !== '') {
        heldOk = p0 !== null && p1 !== null && p0.selfHeld >= 1 && p1.selfHeld >= 1;
        for (const slot of ['MeleeWeapon', 'Held', 'TwoHanded', 'MissileWeapon']) await page.evaluate(`window.acDebug.unwield(${JSON.stringify(slot)})`);
        await page.waitForTimeout(5000);
        const p2 = await partsRead();
        await wieldNow();
        const p3 = await partsRead();
        heldOk = heldOk && p2 !== null && p3 !== null && p2.mismatches === 0 && p3.mismatches === 0 && p2.selfHeld === 0 && p3.selfHeld >= 1;
        heldNote = ` wieldCalls=${JSON.stringify(wieldCalls)} selfHeldBefore=${p0?.selfHeld} unwielded=${p2?.selfHeld} rewielded=${p3?.selfHeld} mismatchesUnwielded=${p2?.mismatches} mismatchesRewielded=${p3?.mismatches}`;
      }
      if (spawnWielder !== '') heldOk = heldOk && p1 !== null && p1.otherHeld >= 1;
      verdicts.PARTS = {
        ok: heldOk && p0 !== null && p1 !== null && p0.objects > 0 && p0.parts > 0 && p0.mismatches === 0 && p1.mismatches === 0,
        note: p0 === null || p1 === null ? 'no records' : `objects=${p1.objects} parts=${p1.parts} nonDefaultParts=${p1.nonDefault} heldCopies=${p1.held} (self=${p1.selfHeld} others=${p1.otherHeld})${heldNote} mismatchesBefore=${p0.mismatches} mismatchesAfter=${p1.mismatches}${p1.mismatches > 0 ? ` first=${JSON.stringify(p1.first)}` : p0.mismatches > 0 ? ` first=${JSON.stringify(p0.first)}` : ''}`,
      };

      const reading = await page.evaluate(READ_JS) as { enabled: boolean | null; stats: { draws?: number } | null };
      const all = Object.values(verdicts).every((v) => v.ok);
      for (const [k, v] of Object.entries(verdicts)) console.log(`VIEWS_${k}=${v.ok ? 'PASS' : 'FAIL'} ${v.note}`);
      writeFileSync(join(dir, 'views.json'), JSON.stringify({ scenario: scenarioName, enabled: reading.enabled, draws: reading.stats?.draws ?? 0, verdicts }, null, 2) + '\n');
      return all ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-views\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[views] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}

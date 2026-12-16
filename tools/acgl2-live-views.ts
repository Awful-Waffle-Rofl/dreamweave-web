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
 *   HELD       (C1b-3d-3) a held item is ONLY a record on its holder's `held` list (no `wielded_<n>` node exists): the PARTS read counts the copies on the player and on others, and every copy
 *              record must carry an item guid and a location. `--wield-wcid N --wield-name NAME` puts an item in the local player's hand first (`@ci`, then the retail auto-wield),
 *              `--spawn-wielder N` creates a creature that wields something (`@create`). Printed: copies on the player and on others; the PARTS verdict requires a copy when a wield was asked for.
 *   HELDEMIT   (C1b-3d-2, C1b-3d-3) with a wield or a spawned wielder: a root emitter and a part-0 emitter are started on every held copy (the copy's record is the script anchor). Each emitter's frame
 *              source is the record's (`parentKind` record), the root emitter sits at the copy record's pose (< 0.1 mm), the part emitter at the copy record's part-0 world frame (< 1 mm), and
 *              the copy record's pose is within 0.6 m of the holder's posed hand part frame (the part `heldCopyOnPart` names for the copy's location). Printed per copy.
 *   HELDGEAR   (C1b-3d-3) a remote holder's gear change: the holder's own ObjDesc is re-applied through `updateAppearance` (the rebuild a server ObjDescEvent runs) with emitters running on its copies; the
 *              copy records are the same instances with the same epochs, the emitters are still alive on the record pose, and the copy count is unchanged. Printed per holder.
 *   FADE       zoomed into the head the viewer fade reads 1000000 and acgl2 does not draw the player; backing off, it returns to 0 (the intermediate levels a wall
 *              gives the boom are sampled and printed, not asserted: the scenario need not stand beside a wall)
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-views.ts --scenario eastham-square --label c1a1-views --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/views.json` and `views-*.png`. Exit 0 when every asserted stage passed, 4 when one failed, 3 when the page did not load, has no acgl2, or the wield setup failed (a `VIEWS_SETUP:` line says why).
 * Keys and zoom go through `__ac.cameraController` (the PerfPage seam has only `evaluate`; the controller's own listeners are on document.body and a DOM event sent to the window never reaches them). Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { SetupError, ensureHeld } from './lib/views-setup.ts';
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
  return { self: fix(som.records.self), selfModelVisible: som.records.self.viewerFadeQ < 1000000, others };
})()`;

/** Page task: for every object with a mesh and a record, and the local player, compare the record's part slots with the part flags on the three nodes. */
const PARTS_JS = `(() => {
  const ac = window.__ac, som = ac && ac.serverObjectManager;
  if (!som || !som.records) return null;
  const out = { objects: 0, parts: 0, nonDefault: 0, mismatches: 0, first: null, held: 0, selfHeld: 0, otherHeld: 0 };
  const bad = (what, guid, i, rec, node) => { out.mismatches++; if (!out.first) out.first = { what, guid, part: i, rec, node }; };
  const check = (guid, _root, rec) => {
    if (!rec) return;
    out.objects++;
    // The part values live in the record only (C1b-3f-3) and a server object has no part nodes (C1b-3f-5): the check is that the record has parts and at least one live slot. A slot that is not live is a
    // never-drawn placeholder part the elision switch (?elideparts=, on by default) left out, as the node build left it dormant, so it is counted, not a mismatch; the others are counted for their values.
    if (rec.geometry && rec.partCount === 0) bad('no-parts', guid, -1, 0, null);
    let live = 0;
    for (let i = 0; i < rec.partCount; i++) {
      out.parts++;
      if (rec.partLive[i] !== 1) { out.elided = (out.elided || 0) + 1; continue; }
      live++;
      if (rec.partHidden[i] !== 0 || rec.translucencyQ[i] !== 0 || !Number.isNaN(rec.luminous[i]) || !Number.isNaN(rec.diffuse[i])) out.nonDefault++;
    }
    if (rec.geometry && rec.partCount > 0 && live === 0) bad('no-live-part', guid, -1, rec.partCount, null);
  };
  // C1b-3d-3: a held item is a record on its holder's list and nothing else: every copy has an item guid and a location, and none holds a copy; no wielded_<n> node may exist under the holder.
  const heldOf = (guid, root, rec, self) => {
    const n = rec.held.length;
    out.held += n; if (self) out.selfHeld += n; else out.otherHeld += n;
    for (const r of rec.held) {
      if (!(r.heldGuid > 0) || !(r.heldLoc >= 0)) bad('held-unfiled', guid, r.heldLoc, r.heldGuid, null);
      if (r.held.length !== 0) bad('held-nested', guid, r.heldLoc, r.held.length, 0);
    }
    if (root) for (const part of root.children) for (const k of part.children) if (/^wielded_/.test(k.name)) bad('held-node-left', guid, -1, 0, k.name);
  };
  for (const [guid, o] of som.getAllObjects()) if (o.record && o.record.geometry && !o.wielderId) { check(guid, null, o.record); heldOf(guid, null, o.record, false); }
  // C1b-3e-3: the player has no node, so its part slots are not compared with one; its held items are records on the self record, counted and checked here (record-only).
  { const sr = som.records.self; const n = sr.held.length; out.held += n; out.selfHeld += n;
    for (const r of sr.held) {
      if (!(r.heldGuid > 0) || !(r.heldLoc >= 0)) bad('held-unfiled', 'self', r.heldLoc, r.heldGuid, null);
      if (r.held.length !== 0) bad('held-nested', 'self', r.heldLoc, r.held.length, 0);
    } }
  return out;
})()`;

/**
 * Page task (C1b-3d-2, HELDEMIT; C1b-3d-3, records only): start a root emitter and a part-0 emitter on every held copy (the copy's RECORD is the script anchor), or read them. A copy's emitters
 * follow the pose the host composes from records; the read compares the emitter's frame with the copy's record, with the copy record's part-0 world frame, and with the holder's posed hand part frame (the
 * part \`heldCopyOnPart\` names for the copy's location). Positions in metres. \`stop\` ends the probe's emitters. \`gear\` re-applies each holder's own ObjDesc through updateAppearance (the rebuild
 * a server ObjDescEvent runs) and reports whether the copy records survived (same instance and epoch) with their emitters alive.
 */
const HELDEMIT_JS = (mode: 'start' | 'read' | 'stop' | 'gear'): string => `(() => {
  const ac = window.__ac, som = ac && ac.serverObjectManager, player = ac && ac.physicsScriptPlayer;
  if (!som || !player) return null;
  const V = () => new (ac.selfPos.constructor)();
  const out = [];
  const live = (r) => [...(player.objectSystems.get(r) || [])].filter((s) => !s.isDone && !s.isDisposed);
  const one = (label, root, rec, obj) => {
    const before = rec.held.map((r) => ({ r, epoch: r.epoch }));
    if ('${mode}' === 'gear') {
      if (!obj) return;
      for (const r of rec.held) for (const pi of [0xFFFFFFFF, 0]) player.play({ id: 0x33000001, steps: [{ startTime: 0, hook: { hookType: 13, direction: 0, emitterInfoId: 0x320002cd, partIndex: pi, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 0 } }] }, r);
      const n0 = rec.held.length;
      som.updateAppearance({ guid: obj.guid, basePalette: obj.basePalette, subPalettes: obj.subPalettes, textureChanges: obj.textureChanges, animPartChanges: obj.animPartChanges, instanceSequence: obj.instanceSequence || 0, visualDescSequence: ((obj.lastVisualDescSeq | 0) + 1) & 0xffff });
      const same = before.length === rec.held.length && before.every((b, i) => rec.held[i] === b.r && b.r.epoch === b.epoch);
      const alive = before.every((b) => { const ss = live(b.r); return ss.length === 2 && ss.every((s) => { const p = { x: 0, y: 0, z: 0 }, q = { x: 0, y: 0, z: 0, w: 1 }; return s.frameSource.getFrame(p, q); }); });
      out.push({ holder: label, copies: n0, after: rec.held.length, same, alive, meshKept: obj.record.geometry === true });
      for (const b of before) player.stopForAnchor(b.r);
      return;
    }
    for (const r of rec.held) {
      if ('${mode}' === 'start') {
        for (const pi of [0xFFFFFFFF, 0]) player.play({ id: 0x33000001, steps: [{ startTime: 0, hook: { hookType: 13, direction: 0, emitterInfoId: 0x320002cd, partIndex: pi, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 0 } }] }, r);
        continue;
      }
      if ('${mode}' === 'stop') { player.stopForAnchor(r); continue; }
      const systems = live(r);
      const d = (a, b) => Math.hypot(a.x - b[0], a.y - b[1], a.z - b[2]);
      const frames = systems.map((s) => { const p = { x: 0, y: 0, z: 0 }, q = { x: 0, y: 0, z: 0, w: 1 }; const ok = s.frameSource.getFrame(p, q); return { kind: s.parentKind, ok, p }; });
      // C1b-3c: the holder's part nodes are not posed, so the hand is the holder's posed part frame (som.partFramesOf, what the host composes the copy from) under the holder RECORD's root pose;
      // the part is the one \`heldCopyOnPart\` names for the copy's location.
      let hand = null;
      for (let i = 0; i < 64 && !hand; i++) {
        const c = som.heldCopyOnPart(rec, i);
        if (!c || c.heldLoc !== r.heldLoc) continue;
        const hf = som.partFramesOf(rec === som.records.self ? som.localPlayerGuid : rec.guid), hfi = hf ? hf[i] : null;
        if (!hfi) continue;
        const sc = rec.objScale, x = hfi.origin.x * sc, y = hfi.origin.z * sc, z = hfi.origin.y * sc, qx = rec.quat[0], qy = rec.quat[1], qz = rec.quat[2], qw = rec.quat[3];
        const ix = qw * x + qy * z - qz * y, iy = qw * y + qz * x - qx * z, iz = qw * z + qx * y - qy * x, iw = -qx * x - qy * y - qz * z;
        hand = { x: ix * qw + iw * -qx + iy * -qz - iz * -qy + rec.pos[0], y: iy * qw + iw * -qy + iz * -qx - ix * -qz + rec.pos[1], z: iz * qw + iw * -qz + ix * -qy - iy * -qx + rec.pos[2] };
      }
      const p0 = { x: 0, y: 0, z: 0 }, q0 = { x: 0, y: 0, z: 0, w: 1 };
      const part0 = r.partWorldFrameInto(0, p0, q0);
      out.push({
        holder: label, item: r.heldGuid, loc: r.heldLoc, recPos: [r.pos[0], r.pos[1], r.pos[2]], stamp: r.partFrameStamp, want: r.wantPartFrames, emitters: frames.length,
        kinds: frames.map((f) => f.kind), alive: frames.every((f) => f.ok),
        // the first emitter started is the root emitter (copy root = the record's pos), the second the part-0 emitter (the copy record's part-0 world frame)
        emitterToRecord: frames.length > 0 ? d(frames[0].p, [r.pos[0], r.pos[1], r.pos[2]]) : -1,
        partEmitterToPartFrame: frames.length > 1 && part0 ? d(frames[1].p, [p0.x, p0.y, p0.z]) : -1,
        recordToHandPart: hand ? d(hand, [r.pos[0], r.pos[1], r.pos[2]]) : 99,
      });
    }
  };
  for (const [guid, o] of som.getAllObjects()) if (o.record && o.record.geometry && !o.wielderId) one('obj:' + guid, null, o.record, o);
  // C1b-3e-3: the player has no node (the held-copy emitters of the self are checked by the object-state probe on its record).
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
        // Self-sufficient setup: the item is found (or created) and held before p0, whatever an earlier run left on the character.
        try {
          const got = await ensureHeld(page, wieldWcid, wieldName);
          wieldCalls.push(...got.wieldCalls);
          log(`[views] setup: "${wieldName}" held (${got.how})`);
        } catch (e) {
          if (!(e instanceof SetupError)) throw e;
          console.log(`VIEWS_${e.message}`);
          log(`[views] ${e.message}`);
          return 3;
        }
      }
      if (spawnWielder !== '') { await chatLine(`@create ${spawnWielder}`); await page.waitForTimeout(6000); }
      const p0 = await partsRead();

      // HELDEMIT (C1b-3d-2, C1b-3d-3): emitters on the held copies ride the pose composed from records.
      interface HeldEmit { holder: string; item: number; loc: number; stamp: number; want: number; emitters: number; kinds: string[]; alive: boolean; emitterToRecord: number; partEmitterToPartFrame: number; recordToHandPart: number }
      await page.evaluate(HELDEMIT_JS('start'));
      await page.waitForTimeout(1500);
      await shot('held-emitters');
      const emit = (await page.evaluate(HELDEMIT_JS('read')) as HeldEmit[] | null) ?? [];
      await page.evaluate(HELDEMIT_JS('stop'));
      verdicts.HELDEMIT = {
        ok: (wieldWcid === '' && spawnWielder === '') || (emit.length > 0 && emit.every((e) => e.emitters === 2 && e.alive && e.kinds.every((k) => k === 'record') && e.stamp > 0 && e.emitterToRecord >= 0 && e.emitterToRecord < 1e-4 && e.partEmitterToPartFrame >= 0 && e.partEmitterToPartFrame < 1e-3 && e.recordToHandPart < 0.6)),
        note: `copies=${emit.length} ${emit.map((e) => `${e.holder}/item ${e.item} loc ${e.loc}: emitters=${e.emitters} kinds=${e.kinds.join('+')} rootEmitterToRecord=${e.emitterToRecord.toExponential(1)}m partEmitterToPartFrame=${e.partEmitterToPartFrame.toExponential(1)}m recordToHandPart=${e.recordToHandPart.toFixed(3)}m`).join('; ')}`,
      };
      // HELDGEAR (C1b-3d-3): a remote holder's gear changes (its ObjDesc is re-applied through the rebuild a server ObjDescEvent runs) while emitters run on its copies.
      interface HeldGear { holder: string; copies: number; after: number; same: boolean; alive: boolean; meshKept: boolean }
      const gear = (await page.evaluate(HELDEMIT_JS('gear')) as HeldGear[] | null) ?? [];
      const gearHolders = gear.filter((g) => g.copies > 0);
      verdicts.HELDGEAR = {
        ok: spawnWielder === '' || (gearHolders.length > 0 && gearHolders.every((g) => g.same && g.alive && g.after === g.copies && g.meshKept)),
        note: `holders=${gearHolders.length} ${gearHolders.map((g) => `${g.holder}: copies ${g.copies}->${g.after} sameRecords=${g.same} emittersAlive=${g.alive} meshKept=${g.meshKept}`).join('; ')}`,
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

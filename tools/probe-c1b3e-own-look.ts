/**
 * probe-c1b3e-own-look - the live check of C1b-3e-1 (own look residency gate) and C1b-3e-2 (self pose / self pick / selfSource / selfGlue on the self ObjectRecord).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/probe-c1b3e-own-look.ts <outdir>
 *
 * One login, then a verdict line per stage (`C1B3E_<STAGE>=ok|FAIL <reading>`; the last line is C1B3E_RC=<0|1>):
 *   LOGIN    the own character is drawn by acgl2: the self record holds parts and its drawn stamp advances frame over frame.
 *   LOOK     an own appearance change (unwield, then re-equip a worn item; each one is an ObjDescEvent) re-dresses the figure: the own-look rebuild counter (__ac.ownLookRebuilds) moves, the figure stays drawn, no
 *            "[AC] Own appearance updated" is lost.
 *   PICK     the own-body find (the same acgl2FindUnderRay + ownFindUnderRay the right-click uses) finds the player from the camera at the chest.
 *   HELD     the own find aimed at the item in the hand (from outside the body) answers with the item's guid (the held copy is in acgl2's layer).
 *   CAST     every weapon is unwielded, the wand is wielded, the combat mode is READ BACK and must be magic (else SKIP/FAIL, never ok), then Flame Bolt I is cast at a spawned drudge:
 *            ok only with a cast on the wire, no refusal text on screen and the figure drawn. The hand glow is read by eye from cast-during.png.
 *   PORTAL   after a teleport (@telepoi) the figure is drawn again at the new place: the self record's pos followed.
 *   (C1b-3e-3, the player has no three model: its script anchor is a childless node and everything else is the self record)
 *   EMITTER  an endless emitter on part 12 of the self record (a PhysicsScript CreateParticle hook, played on the record) is live, and is STILL the same live emitter after the LOOK stage's appearance changes
 *            (the old part transplant moved emitters onto the new part nodes; there are no nodes to move now).
 *   SCRIPT   a PartTranslucency hook on the self record lands in its part slot (the feed's input), and a Cloaked-free player takes it.
 *   FIRSTPERSON  the camera in the head fades the player fully (the record's viewerFadeQ is 1e6), the figure stays filed (its drawn stamp still advances), and leaving the head clears the fade.
 *   DUNGEON  a teleport into a dungeon cell: the figure is drawn there, and the script anchor's cell-lighting flag (the emitters' draw pass) is set; back outside it is clear.
 * Screenshots go to <outdir>. Never reads or logs location.search.
 */
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { adminCommand, enterWorld, sessionArgs, shot, telepoi } from './lib/game-session.js';

const out = process.argv[2] ?? 'runs-acgl2/c1b3e-own-look';
const STREAMED = process.env.C1B3E_STREAMED === '1'; // a streamed-DATs run (`--param datSet=<manifest url>` on a fresh profile): the first frames after login are sampled for a white placeholder figure
const { browser, page } = await enterWorld({ settleMs: STREAMED ? 0 : 8000, viewport: { width: 1280, height: 720 }, ...sessionArgs() }); // sessionArgs: the browser a sim live grant attaches (AC_ATTACH), like every live tool
const ev = <T = unknown>(js: string): Promise<T> => page.evaluate(js) as Promise<T>;
let rc = 0;
const verdict = (stage: string, ok: boolean, reading: unknown): void => {
  if (!ok) rc = 1;
  console.log(`C1B3E_${stage}=${ok ? 'ok' : 'FAIL'} ${JSON.stringify(reading)}`);
};
/** A stage that could not run its check (the precondition is missing): printed as SKIP, visibly not ok, and the run's exit code is non-zero. */
const skipped = (stage: string, why: string, reading: unknown): void => { rc = 1; console.log(`C1B3E_${stage}=SKIP ${why} ${JSON.stringify(reading)}`); };
const SELF = `window.__ac.serverObjectManager.records.self`;
const read = (): Promise<{ parts: number; version: number; stamp: number; faded: number; pos: number[]; held: number[]; rebuilds: number }> => ev(`(() => { const r = ${SELF};
  return { parts: r.partCount, version: r.version, stamp: r.drawnFrame, faded: r.viewerFadeQ, pos: [r.pos[0], r.pos[1], r.pos[2]], held: r.held.map((h) => h.heldGuid), rebuilds: window.__ac.ownLookRebuilds }; })()`);
/** Drawn = the stamp the feed writes advances over a second (the same stamp the object census reads). */
const drawnNow = async (): Promise<{ drawn: boolean; a: number; b: number }> => {
  const a = (await read()).stamp; await page.waitForTimeout(1000); const b = (await read()).stamp;
  return { drawn: b > a && a >= 0, a, b };
};
const logs: string[] = [];
const wireLogs: string[] = [];
page.on('console', (m) => { const t = m.text(); if (/Own appearance updated/i.test(t)) logs.push(t.slice(0, 140)); if (/\[AC\] (unwield|equip)/i.test(t)) wireLogs.push(t.slice(0, 120)); });

// STREAMED (C1b-3e-3 review: no white placeholder figure on a streamed start): sample the first frames after login. A sample is `white` when the figure is filed and drawn and the
// centre of the screen is mostly near-white (untextured parts). Report-only against base parity: the verdict is the count and the first drawn sample, read next to the base's run.
if (STREAMED) {
  const samples: Array<{ t: number; parts: number; drawn: boolean; white: number }> = [];
  const t0 = Date.now();
  let lastStamp = -1;
  while (Date.now() - t0 < 20_000) {
    const r = await read();
    const clip = await page.screenshot({ clip: { x: 520, y: 160, width: 240, height: 400 }, timeout: 5000 }).catch(() => null);
    let white = 0;
    if (clip) { const png = PNG.sync.read(clip); let n = 0; for (let i = 0; i < png.data.length; i += 4) if (png.data[i] > 235 && png.data[i + 1] > 235 && png.data[i + 2] > 235) n++; white = n / (png.data.length / 4); }
    samples.push({ t: Date.now() - t0, parts: r.parts, drawn: r.stamp !== lastStamp && r.stamp >= 0, white: Math.round(white * 1000) / 1000 });
    lastStamp = r.stamp;
    if (samples.length === 6) await shot(page, join(out, 'streamed-early.png'));
  }
  const filed = samples.filter((x) => x.parts > 0);
  const whiteSamples = filed.filter((x) => x.drawn && x.white > 0.35);
  verdict('STREAMED', filed.length > 0 && whiteSamples.length === 0, { samples: samples.length, firstFiledMs: filed[0]?.t ?? null, whiteSamples: whiteSamples.length, maxWhite: Math.max(0, ...filed.map((x) => x.white)), datSet: 'datSet' });
  await shot(page, join(out, 'streamed-settled.png'));
  // POSITIVE CONTROL: the same sampler must flag a white figure. A white block is laid over the sampled clip (the pipeline is the real one: screenshot, decode, count near-white pixels); every control sample has to read white.
  await page.evaluate(`(() => { const d = document.createElement('div'); d.id = 'c1b3e3-white-control'; d.style.cssText = 'position:fixed;left:520px;top:160px;width:240px;height:400px;background:#fff;z-index:2147483647;pointer-events:none'; document.body.appendChild(d); })()`);
  const control: number[] = [];
  for (let i = 0; i < 5; i++) {
    const clip = await page.screenshot({ clip: { x: 520, y: 160, width: 240, height: 400 }, timeout: 5000 }).catch(() => null);
    if (!clip) { control.push(-1); continue; }
    const png = PNG.sync.read(clip); let n = 0; for (let k = 0; k < png.data.length; k += 4) if (png.data[k] > 235 && png.data[k + 1] > 235 && png.data[k + 2] > 235) n++;
    control.push(Math.round(n / (png.data.length / 4) * 1000) / 1000);
    await page.waitForTimeout(100);
  }
  await page.evaluate(`document.getElementById('c1b3e3-white-control')?.remove()`);
  verdict('STREAMED_CONTROL', control.length === 5 && control.every((x) => x > 0.35), { whiteReadings: control, threshold: 0.35 });
  await page.waitForTimeout(3000);
}

// LOGIN
const l0 = await read();
const d0 = await drawnNow();
await shot(page, join(out, 'login.png'));
verdict('LOGIN', l0.parts > 0 && d0.drawn, { parts: l0.parts, stamp: [d0.a, d0.b] });

// EMITTER (start): an endless emitter on part 12 of the self record, played through the script player on the record itself
const EMITTERS = `(() => { const ac = window.__ac; const sys = ac.physicsScriptPlayer.objectSystems.get(${SELF}); return sys ? [...sys].filter((x) => !x.isDone && !x.isDisposed).length : 0; })()`;
await ev(`window.__ac.physicsScriptPlayer.play({ id: 0x3300ffff, steps: [{ startTime: 0, hook: { hookType: 13, direction: 0, emitterInfoId: 0x320002cd, partIndex: 12, offset: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, emitterId: 0 } }] }, ${SELF})`);
await page.waitForTimeout(2000);
const emittersBefore = await ev<number>(EMITTERS);
const wantFrames = await ev<number>(`${SELF}.wantPartFrames`);

// LOOK: an own appearance change
const worn = await ev<Array<{ slot: string; name: string; id: string }>>(`window.acDebug.equipped()`);
const item = worn.find((w) => /Doublet|Shirt|Tunic|Robe|Armor|Cuirass|Breastplate/i.test(w.name)) ?? worn[0];
if (item) {
  const before = await read();
  // `equipped()` names a slot by its EquipMask name, or by hex when the item covers several slots (a doublet): unwield wants the name or the number.
  const slotArg = /^0x/i.test(item.slot) ? String(parseInt(item.slot, 16)) : JSON.stringify(item.slot);
  await ev(`window.acDebug.unwield(${slotArg})`).catch((e) => console.log('unequip error', String(e)));
  await page.waitForTimeout(4000);
  const mid = await drawnNow();
  await shot(page, join(out, 'look-unequipped.png'));
  await ev(`window.acDebug.equip(${JSON.stringify(item.name)})`);
  await page.waitForTimeout(4000);
  const after = await drawnNow();
  await shot(page, join(out, 'look-equipped.png'));
  const a = await read();
  verdict('LOOK', mid.drawn && after.drawn && a.rebuilds > before.rebuilds && a.parts === before.parts && logs.length >= 1,
    { item: item.name, wire: wireLogs, rebuilds: [before.rebuilds, a.rebuilds], parts: [before.parts, a.parts], drawn: [mid.drawn, after.drawn], updatedLogs: logs.length });
} else {
  verdict('LOOK', false, { reason: 'nothing worn to change', worn: worn.length });
}

// EMITTER (end): the look changes did not kill it, and it still rides the record's part frame
const emittersAfter = await ev<number>(EMITTERS);
verdict('EMITTER', emittersBefore >= 1 && emittersAfter === emittersBefore && wantFrames >= 1, { before: emittersBefore, after: emittersAfter, wantPartFrames: wantFrames });

// SCRIPT: a PartTranslucency hook on the self record lands in its part slot
await ev(`window.__ac.physicsScriptPlayer.play({ id: 0x3300fffe, steps: [{ startTime: 0, hook: { hookType: 7, direction: 0, part: 3, start: 0.5, end: 0.5, time: 0 } }] }, ${SELF})`);
await page.waitForTimeout(1500);
const slot = await ev<{ q: number; other: number; live: number }>(`(() => { const r = ${SELF}; return { q: r.translucencyQ[3], other: r.translucencyQ[4], live: r.partLive[3] }; })()`);
await ev(`window.__ac.physicsScriptPlayer.play({ id: 0x3300fffd, steps: [{ startTime: 0, hook: { hookType: 7, direction: 0, part: 3, start: 0, end: 0, time: 0 } }] }, ${SELF})`);
await page.waitForTimeout(1000);
verdict('SCRIPT', slot.live === 1 && slot.q === 500000 && slot.other === 0, slot);

// PICK: the own-body find from the camera at the chest
const pick = await ev<{ distance: number; id: number; toChest: number } | null>(`window.acDebug.ownBodyPickProbe()`);
verdict('PICK', pick !== null && pick.id === 0 && pick.distance > 0 && pick.distance <= pick.toChest + 1.5, { hit: pick });

// CAST: a self spell in the magic stance. A wielded weapon or shield refuses magic mode ("You can't enter magic mode"), so every hand item is unwielded first.
const castLogs: string[] = [];
page.on('console', (m) => { const t = m.text(); if (/can't enter magic|magic mode|Heal Self|cast|fizzle|component/i.test(t)) castLogs.push(t.slice(0, 120)); });
const handNow = await ev<Array<{ slot: string; name: string }>>(`window.acDebug.equipped()`);
for (const h of handNow.filter((w) => /Weapon|Shield|Held|TwoHand|Ammo|Missile/i.test(w.slot) || /Hammer|Sword|Axe|Dagger|Mace|Spear|Staff|Bow|Shield/i.test(w.name))) {
  const slotArg = /^0x/i.test(h.slot) ? String(parseInt(h.slot, 16)) : JSON.stringify(h.slot);
  await ev(`window.acDebug.unwield(${slotArg})`).catch(() => undefined);
  await page.waitForTimeout(1200);
}
await adminCommand(page, '@god');
await page.waitForTimeout(1200);
if (!(await ev<string>(`JSON.stringify(window.acDebug.equipped() || [])`)).includes('Wand')) { await adminCommand(page, '@ci 4799'); await page.waitForTimeout(2500); }
await ev(`window.acDebug.equip('Practice Wand', 'Held')`).catch(() => undefined);
await page.waitForTimeout(3000);
await ev(`window.acDebug.combatMode('magic')`).catch(() => undefined);
await page.waitForTimeout(3500);
const mode = await ev<string>(`window.acDebug.combatModeNow()`);
await shot(page, join(out, 'cast-before.png'));
const equippedAtCast = (await ev<Array<{ name: string }>>(`window.acDebug.equipped()`)).map((e) => e.name);
const wandHeld = equippedAtCast.includes('Practice Wand');
// HELD: the own find at the item in the hand
const heldHit = await ev<{ distance: number; id: number; heldGuid: number; rays?: number; ownGuidsSeen?: number[] } | null>(`window.acDebug.ownBodyPickProbe(true)`);
verdict('HELD', heldHit !== null && heldHit.heldGuid !== 0 && heldHit.id === heldHit.heldGuid, { hit: heldHit });
if (mode !== 'magic' || !wandHeld) {
  skipped('CAST', 'no magic mode with the wand in hand: no cast attempted', { mode, wandHeld, equipped: equippedAtCast });
} else {
  // Flame Bolt I (SpellId.FlameBolt1 = 27, the Practice Wand's own spell: a wand's spell needs no components, which Heal Self VI does) at a drudge spawned for it.
  await adminCommand(page, '@create 19257');
  await page.waitForTimeout(3000);
  const drudge = await ev<number>(`(() => { const o = [...window.__ac.serverObjectManager.objects.values()].filter((o) => /drudge/i.test(o.name || '')).pop(); return o ? o.guid : 0; })()`);
  if (!drudge) {
    skipped('CAST', 'no target spawned: no cast attempted', { mode, wandHeld });
  } else {
    await ev(`window.acDebug.select(${drudge})`);
    const before = castLogs.length;
    await ev(`window.__ac.castSpell(27, ${drudge})`);
    await page.waitForTimeout(500);
    await shot(page, join(out, 'cast-during.png'));
    await page.waitForTimeout(700);
    await shot(page, join(out, 'cast-late.png'));
    await page.waitForTimeout(3000);
    const c = await drawnNow();
    const sent = castLogs.slice(before).some((l) => /CastTargetedSpell|CastUntargetedSpell/i.test(l));
    const screenText = await ev<string>(`document.body.innerText`);
    const refusal = (screenText.match(/You don't have[^\n]{0,50}|You can't enter magic[^\n]{0,30}|You are not[^\n]{0,40}/) ?? [''])[0];
    verdict('CAST', c.drawn && sent && refusal === '' && (await ev<string>(`window.acDebug.combatModeNow()`)) === 'magic', { mode, drawn: c.drawn, castSent: sent, refusal, held: (await read()).held.length, logs: castLogs.slice(0, 3) });
  }
}

// PORTAL: a teleport, then the figure is drawn at the new place
const p0 = await read();
await telepoi(page, 'holtburg', 15_000);
const p1 = await read();
const d1 = await drawnNow();
await shot(page, join(out, 'portal.png'));
const moved = Math.hypot(p1.pos[0] - p0.pos[0], p1.pos[2] - p0.pos[2]);
verdict('PORTAL', d1.drawn && p1.parts > 0 && (moved > 5 || p1.stamp !== p0.stamp), { moved: Math.round(moved), parts: p1.parts, stamp: [d1.a, d1.b] });

// FIRSTPERSON: the camera in the head fades the player fully; the figure stays filed
await ev(`window.__ac.cameraController.enterHead()`);
await page.waitForTimeout(1500);
const fp = await read();
const fpDrawn = await drawnNow();
await shot(page, join(out, 'first-person.png'));
await ev(`window.__ac.cameraController.zoomBy(1)`); // the wheel steps out of the head (CameraSet::Farther; positive = out)
await page.waitForTimeout(1500);
const fpOut = await read();
verdict('FIRSTPERSON', fp.faded === 1000000 && fp.parts > 0 && fpDrawn.drawn && fpOut.faded < 1000000, { faded: [fp.faded, fpOut.faded], parts: fp.parts, stamp: [fpDrawn.a, fpDrawn.b] });

// DUNGEON: a teleport into an env cell; the anchor's cell-lighting flag (emitters' draw pass) follows
const FLAG = `(async () => { const a = await import('/src/effects/ScriptAnchors.ts'); const k = (await import('/src/models/RetailLighting.ts')).CELL_LIGHTING_KEY; const n = a.scriptAnchorNode(${SELF}); return n ? n.userData[k] : 'no-node'; })()`;
const outside = await ev<unknown>(FLAG);
await adminCommand(page, '@teleloc 0x86020115 [190 -240 -11.5] 1 0 0 0', 'chat');
await page.waitForTimeout(20_000);
const inside = await ev<unknown>(FLAG);
const dd = await drawnNow();
const dp = await read();
await shot(page, join(out, 'dungeon.png'));
verdict('DUNGEON', dd.drawn && dp.parts > 0 && inside === true && outside !== true, { drawn: dd.drawn, parts: dp.parts, flagOutside: outside, flagInside: inside });

console.log(`C1B3E_RC=${rc}`);
await browser.close();
process.exit(rc);

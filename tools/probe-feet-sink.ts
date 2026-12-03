/**
 * probe-feet-sink - live measurement for "feet sunken into the ground after portaling".
 *
 * Samples, per frame poll: the simulated feet height (collisionState.feetY), the collision floor
 * (lastFloor), the drawn model root height (playerModelRoot world y), the lowest drawn vertex of the
 * model, and the rendered floor under the player (a vertical ray through the scene's triangles).
 * Standing, then holding W, then standing, at a dungeon arrival and after a second portal.
 *
 * Usage: npx tsx tools/probe-feet-sink.ts [--label x] (dev server + bridge + ACE).
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { enterWorld, teleloc, telepoi, REPO, sessionArgs } from './lib/game-session.js';

const OUT = join(REPO, 'verification', 'probe-feet-sink');
mkdirSync(OUT, { recursive: true });
const args = process.argv.slice(2);
const li = args.indexOf('--label');
const label = li > -1 ? args[li + 1] : 'run';

const SAMPLE_JS = `(() => {
  const d = window.acDebug; const cs = d.collisionState(); const m = d.playerModelRoot();
  if (!m) return { cs, model: null };
  let root = m; while (root.parent) root = root.parent;
  root.updateMatrixWorld(true);
  const px = m.matrixWorld.elements[12], py = m.matrixWorld.elements[13], pz = m.matrixWorld.elements[14];
  let minY = Infinity;
  m.traverse((o) => {
    if (!o.isMesh || !o.visible || !o.geometry || !o.geometry.attributes.position) return;
    const a = o.geometry.attributes.position, e = o.matrixWorld.elements;
    for (let i = 0; i < a.count; i++) {
      const x = a.getX(i), y = a.getY(i), z = a.getZ(i);
      const wy = e[1] * x + e[5] * y + e[9] * z + e[13];
      if (wy < minY) minY = wy;
    }
  });
  // Rendered floor: highest triangle under (px, pz) between py-1.5 and py+0.5, outside the player model.
  let floor = -Infinity, floorName = '';
  const inModel = new Set(); m.traverse((o) => inModel.add(o));
  root.traverse((o) => {
    if (!o.isMesh || inModel.has(o) || !o.geometry || !o.geometry.attributes.position || o.isInstancedMesh || o.isSkinnedMesh) return;
    let vis = true; for (let p = o; p; p = p.parent) if (!p.visible) { vis = false; break; }
    if (!vis) return;
    const g = o.geometry; if (!g.boundingSphere) g.computeBoundingSphere();
    const e = o.matrixWorld.elements; const bs = g.boundingSphere;
    const cx = e[0] * bs.center.x + e[4] * bs.center.y + e[8] * bs.center.z + e[12];
    const cz = e[2] * bs.center.x + e[6] * bs.center.y + e[10] * bs.center.z + e[14];
    const sc = Math.hypot(e[0], e[1], e[2]);
    if (Math.hypot(cx - px, cz - pz) > bs.radius * sc + 0.01) return;
    const a = g.attributes.position, idx = g.index; const n = idx ? idx.count : a.count;
    const W = (i) => { const x = a.getX(i), y = a.getY(i), z = a.getZ(i); return [e[0]*x+e[4]*y+e[8]*z+e[12], e[1]*x+e[5]*y+e[9]*z+e[13], e[2]*x+e[6]*y+e[10]*z+e[14]]; };
    for (let t = 0; t + 2 < n; t += 3) {
      const A = W(idx ? idx.getX(t) : t), B = W(idx ? idx.getX(t + 1) : t + 1), C = W(idx ? idx.getX(t + 2) : t + 2);
      const d = (B[2] - C[2]) * (A[0] - C[0]) + (C[0] - B[0]) * (A[2] - C[2]);
      if (Math.abs(d) < 1e-9) continue;
      const l1 = ((B[2] - C[2]) * (px - C[0]) + (C[0] - B[0]) * (pz - C[2])) / d;
      const l2 = ((C[2] - A[2]) * (px - C[0]) + (A[0] - C[0]) * (pz - C[2])) / d;
      const l3 = 1 - l1 - l2;
      if (l1 < 0 || l2 < 0 || l3 < 0) continue;
      const y = l1 * A[1] + l2 * B[1] + l3 * C[1];
      if (y > py + 0.5 || y < py - 1.5) continue;
      if (y > floor) { floor = y; floorName = o.name || o.parent?.name || ''; }
    }
  });
  return { t: performance.now(), feetY: cs.feetY, lastFloor: cs.lastFloor, x: cs.x, z: cs.z, onGround: cs.onGround, inDungeon: cs.inDungeon,
    modelY: py, localY: m.position.y, minVertexY: minY, renderFloor: floor === -Infinity ? null : floor, floorName };
})()`;

const { browser, page } = await enterWorld(sessionArgs());
const report: Record<string, unknown> = { label };
async function phase(name: string, ms: number, key?: string): Promise<void> {
  const rows: unknown[] = [];
  if (key) await page.keyboard.down(key);
  const end = Date.now() + ms;
  while (Date.now() < end) {
    rows.push(await page.evaluate(SAMPLE_JS));
    await page.waitForTimeout(60);
  }
  if (key) await page.keyboard.up(key);
  report[name] = rows;
  const r = rows as Array<Record<string, number>>;
  const f = (k: string) => r.map((x) => (typeof x[k] === 'number' ? x[k].toFixed(3) : String(x[k]))).slice(0, 40).join(' ');
  console.log(`== ${name}\n feetY ${f('feetY')}\n modelY ${f('modelY')}\n renderFloor ${f('renderFloor')}\n minVertexY ${f('minVertexY')}`);
}
try {
  await page.evaluate('window.acDebug.collisionState()');
  await phase('login-stand', 1500);
  await teleloc(page, '0x86020115 [190 -240 -11.5] 1 0 0 0', 20_000);
  await phase('dungeon1-stand', 1500);
  await phase('dungeon1-walk', 3000, 'w');
  await phase('dungeon1-stand-after', 1500);
  await teleloc(page, '0x86020115 [190 -240 -11.5] 1 0 0 0', 20_000);
  await phase('dungeon2-stand', 1500);
  await phase('dungeon2-walk', 3000, 'w');
  await phase('dungeon2-stand-after', 1500);
  await telepoi(page, 'Holtburg', 25_000);
  await phase('out-stand', 1500);
  await phase('out-walk', 3000, 'w');
  await phase('out-stand-after', 1500);
} finally {
  writeFileSync(join(OUT, `${label}.json`), JSON.stringify(report, null, 1));
  console.log(`wrote ${join(OUT, `${label}.json`)}`);
  await browser.close();
}

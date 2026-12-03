/**
 * probe-cell-floor-terrain - for every surface env cell drawn near a POI: sample its upward floor
 * triangles (drawn height less the +0.05 lift) against the terrain height at the same point, and
 * report how many floor samples lie within a few cm of the terrain (coplanar: depth-fight risk if
 * the lift were removed) and the drawn floor less the BSP floor (outdoorCollision) at the same point.
 *
 * Usage: npx tsx tools/probe-cell-floor-terrain.ts [poi=Holtburg] (dev server + bridge + ACE).
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { enterWorld, telepoi, REPO, sessionArgs } from './lib/game-session.js';

const OUT = join(REPO, 'verification', 'probe-feet-sink');
mkdirSync(OUT, { recursive: true });
const pois = process.argv.slice(2).filter((a) => !a.startsWith('--') && !a.startsWith('http'));
const JS = `(() => {
  const d = window.acDebug; const m = d.playerModelRoot(); let root = m; while (root.parent) root = root.parent;
  root.updateMatrixWorld(true);
  const out = { cells: 0, samples: 0, coplanar: 0, belowTerrain: 0, aboveTerrainHist: {}, drawnMinusBsp: {} };
  root.traverse((g) => {
    if (!g.name || !g.name.startsWith('envcell_')) return;
    out.cells++;
    g.traverse((o) => {
      if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return;
      const a = o.geometry.attributes.position, idx = o.geometry.index, e = o.matrixWorld.elements; const n = idx ? idx.count : a.count;
      const W = (i) => { const x = a.getX(i), y = a.getY(i), z = a.getZ(i); return [e[0]*x+e[4]*y+e[8]*z+e[12], e[1]*x+e[5]*y+e[9]*z+e[13], e[2]*x+e[6]*y+e[10]*z+e[14]]; };
      for (let t = 0; t + 2 < n; t += 3) {
        const A = W(idx ? idx.getX(t) : t), B = W(idx ? idx.getX(t+1) : t+1), C = W(idx ? idx.getX(t+2) : t+2);
        const ux = B[0]-A[0], uy = B[1]-A[1], uz = B[2]-A[2], vx = C[0]-A[0], vy = C[1]-A[1], vz = C[2]-A[2];
        const nx = uy*vz-uz*vy, ny = uz*vx-ux*vz, nz = ux*vy-uy*vx; const len = Math.hypot(nx, ny, nz); if (len < 1e-9) continue;
        if (Math.abs(ny / len) < 0.95) continue; // floors (either winding)
        const cx = (A[0]+B[0]+C[0])/3, cy = (A[1]+B[1]+C[1])/3, cz = (A[2]+B[2]+C[2])/3;
        const f = d.floorAt(cx, cz, cy + 0.3);
        if (f.terrain === null) continue;
        out.samples++;
        const raw = cy - 0.05; const dt = raw - f.terrain;
        if (Math.abs(dt) < 0.02) out.coplanar++;
        if (dt < -0.02) out.belowTerrain++;
        const bin = dt < -0.5 ? '<-0.5' : dt > 0.5 ? '>0.5' : (Math.round(dt * 50) / 50).toFixed(2);
        out.aboveTerrainHist[bin] = (out.aboveTerrainHist[bin] || 0) + 1;
        if (f.outdoor !== null && Math.abs(f.outdoor - cy) < 0.3) { const k = (Math.round((cy - f.outdoor) * 100) / 100).toFixed(2); out.drawnMinusBsp[k] = (out.drawnMinusBsp[k] || 0) + 1; }
      }
    });
  });
  return out;
})()`;
const { browser, page } = await enterWorld(sessionArgs());
const report: Record<string, unknown> = {};
try {
  for (const poi of pois.length ? pois : ['Holtburg']) {
    await telepoi(page, poi, 30_000);
    report[poi] = await page.evaluate(JS);
    console.log(poi, JSON.stringify(report[poi]));
  }
} finally {
  writeFileSync(join(OUT, 'cell-floor-terrain.json'), JSON.stringify(report, null, 1));
  await browser.close();
}

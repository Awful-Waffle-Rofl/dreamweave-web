/**
 * acgl2-milestone-gallery: pairs the shots of a reference run (tools/acgl2-milestone-shots.ts --driver three, fdf0e334) with the shots of a candidate run (--driver acgl2) into one index.html:
 * every frame beside its reference, plus a diff image and the share of pixels that differ by more than 16/255 in a channel (a gallery for a human; two renderers never match pixel for pixel).
 *
 *   npx tsx tools/acgl2-milestone-gallery.ts --ref <dir with manifest.json> --cand <dir with manifest.json> --out <dir> [--title T]
 *
 * Copies the PNGs into <out>/ref, <out>/cand and <out>/diff so the page's links are relative and the directory can be moved. A frame on one side only is a row with the other side empty.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { MILESTONE_SHOTS, galleryHtml, pairFiles, type ShotManifest } from './lib/acgl2-milestone-lib.ts';

const THRESHOLD = 16;

/** Share of pixels whose largest channel delta exceeds the threshold, and the diff image (red over it, the dimmed candidate elsewhere). Different sizes: null. */
export function diffImages(a: Buffer, b: Buffer, threshold = THRESHOLD): { share: number; png: Buffer } | null {
  const pa = PNG.sync.read(a), pb = PNG.sync.read(b);
  if (pa.width !== pb.width || pa.height !== pb.height) return null;
  const out = new PNG({ width: pa.width, height: pa.height });
  let n = 0;
  for (let i = 0; i < pa.data.length; i += 4) {
    const d = Math.max(Math.abs(pa.data[i] - pb.data[i]), Math.abs(pa.data[i + 1] - pb.data[i + 1]), Math.abs(pa.data[i + 2] - pb.data[i + 2]));
    if (d > threshold) { n++; out.data[i] = 255; out.data[i + 1] = 0; out.data[i + 2] = 0; } else { out.data[i] = pb.data[i] >> 2; out.data[i + 1] = pb.data[i + 1] >> 2; out.data[i + 2] = pb.data[i + 2] >> 2; }
    out.data[i + 3] = 255;
  }
  return { share: n / (pa.width * pa.height), png: PNG.sync.write(out) };
}

function readManifest(dir: string): ShotManifest | null {
  const p = join(dir, 'manifest.json');
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as ShotManifest : null;
}

function main(argv: string[]): number {
  const get = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const refDir = get('ref'), candDir = get('cand'), outDir = get('out');
  if (!refDir || !candDir || !outDir) { console.error('usage: acgl2-milestone-gallery.ts --ref <dir> --cand <dir> --out <dir> [--title T]'); return 2; }
  const ref = readManifest(resolve(refDir)), cand = readManifest(resolve(candDir));
  if (!ref && !cand) { console.error('neither directory has a manifest.json'); return 3; }
  const out = resolve(outDir);
  for (const d of ['ref', 'cand', 'diff']) mkdirSync(join(out, d), { recursive: true });
  const watchOf = (id: string): string => MILESTONE_SHOTS.find((s) => s.id === id)?.watch ?? '';
  const pairs = pairFiles(ref, cand, watchOf);
  for (const p of pairs) {
    if (p.ref) copyFileSync(join(resolve(refDir), p.ref), join(out, 'ref', p.ref));
    if (p.cand) copyFileSync(join(resolve(candDir), p.cand), join(out, 'cand', p.cand));
    if (p.ref && p.cand) {
      const d = diffImages(readFileSync(join(out, 'ref', p.ref)), readFileSync(join(out, 'cand', p.cand)));
      if (d) { writeFileSync(join(out, 'diff', p.cand), d.png); p.diff = p.cand; p.share = d.share; }
    }
  }
  const notes = [
    `reference ${ref ? `${ref.sha} (${ref.driver}, ${ref.side}, ${ref.at})` : 'absent'}; candidate ${cand ? `${cand.sha} (${cand.driver}, ${cand.side}, ${cand.at})` : 'absent'}`,
    'Two renderers: expect differences everywhere; read the images, the share is a pointer, not a verdict.',
    ...[...(ref?.shots ?? []).map((s) => ['ref', s] as const), ...(cand?.shots ?? []).map((s) => ['cand', s] as const)].flatMap(([side, s]) => (s.why ? [`${side} ${s.id}: ${s.status} - ${s.why}`] : [])),
    ...[...(ref?.shots ?? []).map((s) => ['ref', s] as const), ...(cand?.shots ?? []).map((s) => ['cand', s] as const)].flatMap(([side, s]) => s.notes.map((n) => `${side} ${s.id}: ${n}`)),
  ];
  writeFileSync(join(out, 'index.html'), galleryHtml(get('title') ?? 'acgl2 milestone A/B', ref ? `fdf0e334 reference (${ref.driver})` : 'reference', cand ? `candidate ${cand.sha.slice(0, 8)} (${cand.driver})` : 'candidate', pairs, 'ref', 'cand', 'diff', notes));
  console.log(`MILESTONE_GALLERY rows=${pairs.length} paired=${pairs.filter((p) => p.ref && p.cand).length} out=${join(out, 'index.html')}`);
  return 0;
}

if (process.argv[1] && /acgl2-milestone-gallery\.ts$/.test(process.argv[1])) process.exit(main(process.argv.slice(2)));

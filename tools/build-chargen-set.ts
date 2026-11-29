/**
 * Build DreamWeave's on-demand character-creation preview set from a local
 * portal.dat. Only the portal.dat entries the character creator's paper doll
 * reads are written; the output is generated, lives outside git and is never
 * committed. Format and layout: packages/renderer/src/dreamweave/chargenSet/format.ts.
 *
 *   npx tsx tools/build-chargen-set.ts --portal <client_portal.dat> --out <dir>
 *
 * Refuses unless the portal.dat's SHA-256 is DAT_PINS.portal, and refuses an
 * --out inside this repository. Deterministic: two runs write identical bytes.
 * Deploying the output is owner-only (see docs/chargen-set.md).
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.ts';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { objectPath, packPath, pointerPath } from '../packages/renderer/src/dreamweave/chargenSet/format.ts';
import { buildChargenSet, type SizeReport } from './lib/chargen-set-build.ts';

const ROOT = resolve(import.meta.dirname, '..');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** True when `p` is inside this repository's directory or inside any git work tree. */
export function insideGitWorktree(p: string): boolean {
  const abs = resolve(p);
  if (abs === ROOT || abs.startsWith(ROOT + sep)) return true;
  let dir = abs;
  while (!existsSync(dir)) dir = dirname(dir);
  try {
    execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function sha256File(path: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('error', rej).on('end', () => res(h.digest('hex')));
  });
}

const kb = (n: number): string => `${(n / 1024).toFixed(0)} KB`;
const mb = (n: number): string => `${(n / 1048576).toFixed(2)} MB`;

export function formatReport(r: SizeReport): string {
  const L: string[] = [];
  L.push(`chargen set ${r.set}`, `portal ${r.portal}`, '');
  L.push('| heritage + sex | pack files | pack (gz) | big files | big (gz) | first figure | requests |', '|---|---:|---:|---:|---:|---:|---:|');
  for (const p of r.pairs) L.push(`| ${p.pair} | ${p.packFiles} | ${kb(p.packStored)} | ${p.figureBigFiles} | ${kb(p.figureBigBytes)} | ${kb(p.firstFigureBytes)} | ${p.firstFigureRequests} |`);
  const f = r.firstFigureBytes, cb = r.clickBytes, cr = r.clickRequests, t = r.totals;
  L.push('', `first figure bytes: median ${kb(f.median)}, p90 ${kb(f.p90)}, worst ${kb(f.max)}`);
  L.push(`single click (${r.clickCount} option values, vs the default figure): bytes median ${kb(cb.median)}, p90 ${kb(cb.p90)}, worst ${kb(cb.max)}; requests median ${cr.median}, p90 ${cr.p90}, worst ${cr.max}`);
  L.push(`${t.packs} packs: ${mb(t.packsStoredBytes)} stored (sum of their files' own gzip ${mb(t.packsSumOfFileGzip)}; index JSON ${kb(t.indexBytes)} raw)`);
  L.push(`${t.bigObjects} big objects (${t.bigFiles} ids): ${mb(t.bigStoredBytes)} stored`);
  L.push(`reachable: ${t.reachableFiles} files, ${mb(t.reachableGzipBytes)} gzip; whole set on disk: ${mb(t.storedBytes)}`);
  return L.join('\n');
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

async function main(): Promise<void> {
  const portal = arg('portal');
  const out = arg('out');
  if (!portal || !out) { console.error('usage: tools/build-chargen-set.ts --portal <client_portal.dat> --out <dir>'); process.exit(2); }
  if (insideGitWorktree(out)) { console.error(`refusing --out ${out}: it is inside a git work tree (the generated set is never committed)`); process.exit(2); }
  if (!existsSync(portal)) { console.error(`no such file ${portal}`); process.exit(2); }
  const pin = DAT_PINS.portal!;
  const sha = await sha256File(portal);
  if (sha !== pin.sha256 || statSync(portal).size !== pin.size) {
    console.error(`refusing ${portal}: sha256 ${sha} is not DAT_PINS.portal ${pin.sha256}`);
    process.exit(2);
  }
  const db = new DatDatabase(new FileDatBytes(portal));
  const set = await buildChargenSet(db, sha);

  const base = resolve(out);
  const v1 = join(base, dirname(pointerPath()));
  rmSync(v1, { recursive: true, force: true }); // a clean tree: stale objects never linger
  for (const sub of ['p', 'o']) mkdirSync(join(v1, sub), { recursive: true });
  for (const p of set.packs) writeFileSync(join(base, packPath(p.hash)), p.stored);
  for (const [h, bytes] of set.objects) writeFileSync(join(base, objectPath(h)), bytes);
  writeFileSync(join(base, pointerPath()), set.pointerBytes);
  writeFileSync(join(base, 'report.json'), JSON.stringify(set.report, null, 2) + '\n');
  console.log(formatReport(set.report));
  console.log(`\nwrote ${listFiles(v1).length} files under ${relative(process.cwd(), join(base, 'chargen')) || join(base, 'chargen')}`);
}

if (import.meta.url === `file://${process.argv[1]}`) void main();

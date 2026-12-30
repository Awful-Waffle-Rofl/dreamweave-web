/**
 * Selftest of tools/lib/firefox-login-ab-lib.ts and firefox-profile.ts: `npx tsx tools/firefox-login-ab.selftest.ts`. Exit 0 all passed, 1 not.
 * The good input (firefox-login-ab.fixture.json) is what one real run recorded on the alt PC (one login per build, raw-0B.json and raw-1A.json of the
 * run's output, pictures cut to 0.5 s before the tunnel until 3.5 s after the world); every bad input below is that data with one thing changed.
 */
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { stopProfile } from './lib/firefox-profile.ts';
import {
  buildProblem, bundlesProblem, comparisonProblem, loginRow, orderProblem, presetProblem, summary, tunnelTimes, type LoginRaw, type Row,
} from './lib/firefox-login-ab-lib.ts';

let bad = 0;
const check = (name: string, ok: boolean, more = ''): void => { if (ok) console.log(`ok   ${name}`); else { bad++; console.error(`FAIL ${name} ${more}`); } };
const refused = (name: string, f: () => unknown, why: RegExp): void => {
  try { const r = f(); check(name, false, `accepted: ${JSON.stringify(r).slice(0, 200)}`); } catch (e) { check(name, why.test((e as Error).message), `refused for another reason: ${(e as Error).message}`); }
};

type Recorded = LoginRaw & { own: string[]; other: string[] };
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./firefox-login-ab.fixture.json', import.meta.url)), 'utf8')) as { B: Recorded; A: Recorded };
const before = new Set(fixture.B.own), after = new Set(fixture.A.own);
const row = (raw: LoginRaw, own = after, other = before): Row => loginRow(1, 'A', raw, own, other);
const changed = (f: (r: Recorded) => void): Recorded => { const c = structuredClone(fixture.A); f(c); return c; };

const rb = loginRow(0, 'B', fixture.B, before, after), ra = row(fixture.A);
// Exactly the rows the recording run itself logged for these two logins.
const figures = (r: Row): string => [r.programs, r.linksAfterWindow, r.unfinishedLinks, r.tunnelMs, r.blockedDocMs, r.blockedMs, r.longestStopMs, r.lastLinkVsWorldMs, r.pictures].join();
// join() writes null as nothing.
check('the recorded login before gives its row, with 10 links never asked for and so no last finish', figures(rb) === '78,0,10,14276,18433,16441,13067,,35', figures(rb));
check('the recorded login after gives its row', figures(ra) === '29,0,0,4327,6565,4283,3130,455,109', figures(ra));
check('blocks from the document start include those from the tunnel start', ra.blockedDocMs > ra.blockedMs && ra.longestBlockDocMs >= ra.longestBlockMs, JSON.stringify(ra));

// wrong build
refused('a login on the other build is refused', () => row(fixture.A, before, after), /not in its build/);
refused('a login that names no script is refused', () => row(changed((r) => { r.scripts = []; })), /no \/assets/);
check('identical bundles are refused', bundlesProblem(after, new Set(after)) !== null && bundlesProblem(before, after) === null);
check('a login that cannot tell the builds apart is refused', buildProblem(fixture.A.scripts, after, after) !== null);

// wrong preset
refused('Classic is refused', () => row(changed((r) => { r.preset = '{"chosen":"classic","active":"classic"}'; })), /not at High/);
refused('High chosen but not active is refused', () => row(changed((r) => { r.preset = '{"chosen":"high","active":"medium"}'; })), /not at High/);
check('an unreadable preset is refused', presetProblem('') !== null && presetProblem(fixture.A.preset) === null);

// links
const unfinished = row(changed((r) => { r.data.links.at(-1)!.done = null; }));
check('an unfinished link is counted and leaves the last finish unknown, never the submit time', unfinished.unfinishedLinks === 1 && unfinished.lastLinkVsWorldMs === null, JSON.stringify(unfinished));
check('the table reads n/a for it', summary([{ ...ra, build: 'B' }, unfinished]).some((l) => /^last link finished.*\| 455 \(455\.\.455\) \| n\/a \| n\/a \| n\/a$/.test(l)), summary([{ ...ra, build: 'B' }, unfinished]).join('\n'));
const world = tunnelTimes(fixture.A.data).world;
const late = row(changed((r) => { r.data.links.push({ at: world + 9000, done: world + 9500 }); }));
check('a link after the window is reported and is the last one', late.linksAfterWindow === ra.linksAfterWindow + 1 && late.programs === ra.programs && late.lastLinkVsWorldMs === 9500, JSON.stringify(late));
const early = row(changed((r) => { r.data.links.unshift({ at: tunnelTimes(r.data).up - 10_000, done: tunnelTimes(r.data).up - 9000 }); }));
check('a link made earlier does not move either block window', early.blockedMs === ra.blockedMs && early.blockedDocMs === ra.blockedDocMs && early.longestBlockMs === ra.longestBlockMs, JSON.stringify(early));

// tunnel start
refused('a tunnel that began before the hook is refused', () => row(changed((r) => { r.data.installState = 3; })), /before the hook/);
refused('a hook that never attached is refused', () => row(changed((r) => { r.data.installState = null; })), /never attached/);

// missing pictures
const t = tunnelTimes(fixture.A.data);
refused('no pictures is refused', () => row(changed((r) => { r.pictures = []; })), /no compositor screenshots/);
refused('a recording that lost its beginning is refused', () => row(changed((r) => { r.pictures = r.pictures.filter((p) => p.t > t.up); })), /lost its beginning/);
refused('a recording that ends before the world is refused', () => row(changed((r) => { r.pictures = r.pictures.filter((p) => p.t < t.world); })), /ends early/);
refused('one still picture across the tunnel is refused', () => row(changed((r) => { r.pictures = r.pictures.map((p) => ({ t: p.t, hash: 'same' })); })), /different pictures/);

// order, medians
check('--order needs both letters and only them', ['BAXB', 'BBBB', 'AAA', ''].every((o) => orderProblem(o) !== null) && orderProblem('BAABBA') === null && orderProblem('BA') === null);
const slow: Row = { ...ra, tunnelMs: ra.tunnelMs + 60_000, reloaded: true };
const table = summary([rb, ra, slow]);
check('a reloaded login is left out of the medians', table.some((l) => l.startsWith(`tunnel ms | ${rb.tunnelMs} (${rb.tunnelMs}..${rb.tunnelMs}) | ${ra.tunnelMs} (${ra.tunnelMs}..${ra.tunnelMs}) |`)) && table.some((l) => l.startsWith('1 reloaded')), table.join('\n'));
check('a build with only reloaded logins fails the comparison', comparisonProblem([rb, slow]) !== null && comparisonProblem([rb, ra]) === null);

// the profile file never survives
const dir = mkdtempSync(join(tmpdir(), 'ffab-selftest-'));
try {
  for (const [name, bytes, readable] of [['plain', Buffer.from('{}'), true], ['gzip', gzipSync('{}'), true], ['corrupt gzip', Buffer.from([0x1f, 0x8b, 1, 2, 3]), false]] as const) {
    const path = join(dir, 'profile');
    writeFileSync(path, bytes);
    let read = '';
    try { read = (await stopProfile(async () => ({ path }))).toString('utf8'); } catch { /* the corrupt one */ }
    check(`stopProfile removes the ${name} file`, !existsSync(path) && (read === '{}') === readable, `read ${JSON.stringify(read)}`);
  }
} finally { rmSync(dir, { recursive: true, force: true }); }

console.log(bad ? `${bad} FAILED` : 'all checks passed');
process.exit(bad ? 1 : 0);

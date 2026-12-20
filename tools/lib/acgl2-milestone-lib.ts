/**
 * The milestone A/B kit (docs/acgl2-milestone.md): the shot manifest, the seeded Math.random page script, the per-frame statistics of the interleaved perf A/B and the gallery page.
 * Pure (no browser, no file access): tools/acgl2-milestone-shots.ts drives the shots, tools/acgl2-milestone-perf.ts and tools/acgl2-milestone-gallery.ts read what they wrote,
 * and tests/verify-acgl2-milestone.ts pins this file.
 *
 * The reference is the pre-acgl2 three.js client (dreamweave-web fdf0e334). Every shot is taken the same way on both builds: the same scenario (teleport, heading, pitch, boom, graphics preset and
 * tier pins: the owner's High preset with draw distance 15), the same pinned world look (time of day, day group, absolute day), the same yaw views, the same viewport.
 */

/** One captured view or frame of a shot. */
export interface ShotFile { name: string; /** Compass degrees added to the scenario heading (stills), or null for a strip frame. */ headingOffset: number | null; /** Strip frames: ms after the shot's action (or its start). */ atMs: number | null; w: number; h: number }

export interface ShotResult { id: string; scenario: string; kind: 'still' | 'strip'; status: 'ok' | 'failed'; why: string | null; files: ShotFile[]; notes: string[] }

export interface ShotManifest { side: string; driver: 'three' | 'acgl2'; sha: string; at: string; viewport: { w: number; h: number } | null; shots: ShotResult[] }

/** A page script per renderer family; `both` runs on either. */
export interface PageScripts { both?: string; three?: string; acgl2?: string }

export interface ShotSpec {
  id: string;
  scenario: string;
  /** What the item checks (printed in the gallery). */
  watch: string;
  kind: 'still' | 'strip';
  /** Stills: yaw views as compass degrees added to the scenario's own heading. */
  headings: readonly number[];
  /** The night number clear nights hash (both builds pinned to the same). Absent: not pinned. */
  absoluteDay?: number;
  /** Sky particles stay as the scenario pins them (shown) and `Math.random` is seeded, instead of being hidden for determinism. */
  skyParticles?: 'seeded';
  /** Run once after the world look is pinned and the settle is over (a cast, a probe). */
  action?: PageScripts;
  /** Strips: the gaps in ms between consecutive frames, the first measured from the action (or the end of the settle). */
  gapsMs?: readonly number[];
  /** The account the shot needs ('god': a Developer account that can cast and use staff commands; pin it with --account). */
  needs?: 'god';
  /** The shot needs this item (weenie class id and exact name) in the main hand before its action: a character that wields no caster (or a melee weapon) cannot enter magic mode, and the client then sends no cast (`Cast suppressed: ... magic mode refused`). */
  caster?: { wcid: string; name: string };
  /** The reference build cannot take this shot (the page hook does not exist there): why. The shot is then candidate-only. */
  noReference?: string;
}

/** `Math.random` replaced by a seeded stream (mulberry32): the same draws on both pages for the same call order. A stream seeded mid-session still differs in call order, so it pins the distribution, not the pixels. */
export function seededRandomJs(seed: number): string {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('seededRandomJs: the seed is a whole number from 0 to 2^32-1');
  return `(() => { let a = ${seed} >>> 0; Math.random = function () { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; return true; })()`;
}

/** The same stream in the tool's own process: the golden values the tests pin (so a change to the page script's arithmetic is a visible diff). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export const SKY_SEED = 20261214;

/** The cast the C5b live check uses (tools/acgl2-live-particles.ts --cast): `@god` and `@addspell` first (a Developer account; the spell must be known), a pause for the server, then `window.__castSpell` (exposed by main.ts on fdf0e334 and on acgl2), self-cast. A page without it answers 'no __castSpell'. `@requirecomps off` turns the character's spell-component requirement off: every cast burns the components, and a cast of a character that has run out is refused by the server (UseDone 0x400) before any windup or effect, which the shot then showed as "nothing drawn". */
export const CAST_JS = (spellId: number): string => `(async () => { const f = window.__castSpell, c = window.acDebug && window.acDebug.sendChat; if (typeof f !== 'function') return 'no __castSpell'; if (typeof c === 'function') { c('@god'); c('@addspell ${spellId}'); c('@requirecomps off'); await new Promise((r) => setTimeout(r, 1500)); } try { f(${spellId}, null); return true; } catch (e) { return 'threw ' + String(e && e.message || e).slice(0, 120); } })()`;

export const HAND_SPELL = 1161;

/** The caster the hand-cast shot holds: the plain Wand (weenie 2472, a Held-slot caster), created with `@ci` when the character carries none. */
export const HAND_CASTER = { wcid: '2472', name: 'Wand' } as const;

/**
 * The shot list. Each id is the file stem in `<out>/<side>/`. Scenarios are perf-lab/scenarios names; every scenario carries the owner's usual graphics settings
 * (preset High, landscape draw distance 15, degrade multiplier pinned to 1, adaptive resolution off) and its own time of day.
 */
export const MILESTONE_SHOTS: readonly ShotSpec[] = [
  { id: 'eastham-noon', scenario: 'eastham-square', kind: 'still', headings: [0, 90, 180, 270], watch: 'standard set: Eastham square at noon, four headings (alpha-clip shadow casters, terrain, sky, character)' },
  { id: 'eastham-night', scenario: 'eastham-square-night', kind: 'still', headings: [0, 90, 180, 270], absoluteDay: 1000, watch: 'night sky tint (teal-green on fdf0e334, blue plus mauve on acgl2 at 12-14) and the warm ground light pool round the player (a carried fire item on fdf0e334)' },
  { id: 'holtburg', scenario: 'holtburg-town-view', kind: 'still', headings: [0, 180], watch: 'standard set: Holtburg town view (owner slow view), noon' },
  { id: 'inn-a9b4', scenario: 'inn-a9b4', kind: 'still', headings: [0, 180], watch: 'standard set: the Holtburg inn interior, noon' },
  { id: 'inn-a9b4-night', scenario: 'inn-a9b4-night', kind: 'still', headings: [0], absoluteDay: 1000, watch: 'owner settings at night: the inn interior with the night sky and lights' },
  { id: 'door-hill', scenario: 'door-hill-a9b4', kind: 'still', headings: [0], watch: 'owner bug 2026-12-14 (bugdepth): standing on the Holtburg hill (0xA9B40012) below a house; its door, steps, crates and fence pieces must be hidden by the terrain in front of them, not drawn over it' },
  { id: 'drift-hub', scenario: 'ms-drift-hub', kind: 'still', headings: [0, 90, 180, 270], watch: 'standard set: the Drift hub (cell 0x0133, realm 1), four headings' },
  { id: 'drift-021e', scenario: 'ms-drift-021e', kind: 'still', headings: [0, 180], watch: 'Drift interior cell 0x0007021e (#661): fdf0e334 draws the room geometry; acgl2 captured a dark void and one flame emitter' },
  { id: 'drift-026e', scenario: 'ms-drift-026e', kind: 'still', headings: [0, 180], watch: 'Drift interior cell 0x0007026e (#661): same check (no recorded standing point: the 021e one is used)' },
  { id: 'sky-particles-night', scenario: 'ms-sky-particles-night', kind: 'strip', headings: [0], absoluteDay: 1000, skyParticles: 'seeded', gapsMs: [0, 1500, 1500], watch: 'sky particle emitters at night, Math.random seeded on both pages; compare density, colour and motion of the streaks, not positions' },
  { id: 'hand-cast', scenario: 'ms-hand-cast', kind: 'strip', headings: [0], needs: 'god', action: { both: CAST_JS(HAND_SPELL) }, caster: HAND_CASTER, gapsMs: [150, 250, 400, 600, 900], watch: 'hand part emitters while casting spell 1161 with a wand in hand (the shot sets up the wand and turns components off): the blue glow at the hands and the sparkle tail, on both builds; a character that wields no caster, or has no components, casts nothing and the frames are empty on either' },
  { id: 'nametag-height', scenario: 'eastham-square', kind: 'still', headings: [0], watch: 'nametag height (#670): acgl2 only (acDebug.nametagsProbe is not in fdf0e334); a remote holding a tall item is an owner in-game check', action: { acgl2: `(() => { const d = window.acDebug; if (!d || typeof d.nametagsProbe !== 'function') return 'no nametagsProbe'; d.nametagsProbe(true); return true; })()` }, noReference: 'fdf0e334 has no acDebug.nametagsProbe (git grep fdf0e334 returns nothing); the tag needs a plugin window there' },
  { id: 'transparent-part-pulse', scenario: 'ms-pulse-statics', kind: 'strip', headings: [0], gapsMs: [0, 1500, 1500, 1500, 1500, 1500], watch: 'TransparentPart pulse: a Setup 0x020011c3 static fades part 0 in and out over a loop of about 8 s; six frames 1.5 s apart' },
  { id: 'magma-room', scenario: 'ms-magma-006e', kind: 'still', headings: [0], watch: 'lighting A/B (F1a per-pixel light): the magma room of dungeon 0x006E, an interior cell with dynamic lights, one heading; the lava scroll is the pinned clock' },
  { id: 'magma-uv-scroll', scenario: 'ms-magma-006e', kind: 'strip', headings: [0], gapsMs: [0, 700, 700, 700], watch: 'lava / portal UV scroll: the magma floor of dungeon 0x006E (Setup 0x02000da8 tiles) scrolls between frames' },
];

export function shotById(id: string): ShotSpec {
  const s = MILESTONE_SHOTS.find((x) => x.id === id);
  if (!s) throw new Error(`unknown shot ${id} (${MILESTONE_SHOTS.map((x) => x.id).join(', ')})`);
  return s;
}

/** The scenarios the milestone perf A/B times (the standard perf-lab scenes that run without a server-side setup: no prep, no realm, no spawn). dungeon-1 is PERF ONLY: its pink is a shifting light / haze that cannot be compared frame to frame (owner ruling 2026-12-15), so it has no entry in MILESTONE_SHOTS; its frame times are fine. */
export const PERF_SCENES: readonly string[] = ['eastham-square', 'eastham-square-night', 'holtburg-town-view', 'inn-a9b4', 'dungeon-1'];

// ---- per-frame statistics ---------------------------------------------------------------------------------------------------------------------

/** Linear-interpolated percentile of an unsorted sample (p in 0..1). */
export function percentile(xs: readonly number[], p: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b), r = (s.length - 1) * p, lo = Math.floor(r), hi = Math.ceil(r);
  return s[lo] + (s[hi] - s[lo]) * (r - lo);
}

export interface FrameStats { n: number; mean: number; median: number; p95: number }
export function frameStats(xs: readonly number[]): FrameStats {
  const n = xs.length;
  return { n, mean: n === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / n, median: percentile(xs, 0.5), p95: percentile(xs, 0.95) };
}

/** One chunk record of tools/acgl2-verify-ab.ts (`verify-perf.json` `chunks`): the per-frame CPU and CPU+sync times of 100 frames of one arm. `parent` is the reference build. */
export interface PerfChunk { rep: number; arm: 'parent' | 'candidate'; cpu: number[]; total: number[] }

export interface PerfRow { scene: string; column: 'cpu' | 'total' | 'sync'; ref: FrameStats; cand: FrameStats; deltaMedianPct: number; deltaP95Pct: number; flagged: boolean }

/** A candidate worse than the reference by more than this share of a statistic is flagged. */
export const REGRESSION_FLAG = 0.10;

const pct = (cand: number, ref: number): number => (ref === 0 || !Number.isFinite(ref) ? NaN : ((cand - ref) / ref) * 100);

/**
 * Rows for one scene: the per-frame samples of every paired rep pooled per arm. `sync` is total - cpu per frame (the time after the CPU returned until the GPU finished: the proxy the perf A/B
 * has for GPU, tools/lib/acgl2-verify-lib.ts). Flagged when the candidate's median or p95 exceeds the reference's by more than REGRESSION_FLAG.
 */
export function perfRows(scene: string, chunks: readonly PerfChunk[]): PerfRow[] {
  const take = (arm: 'parent' | 'candidate', col: 'cpu' | 'total' | 'sync'): number[] => chunks.filter((c) => c.arm === arm).flatMap((c) => (col === 'sync' ? c.total.map((t, i) => t - c.cpu[i]) : c[col]));
  return (['cpu', 'total', 'sync'] as const).map((column) => {
    const ref = frameStats(take('parent', column)), cand = frameStats(take('candidate', column));
    const dm = pct(cand.median, ref.median), dp = pct(cand.p95, ref.p95);
    return { scene, column, ref, cand, deltaMedianPct: dm, deltaP95Pct: dp, flagged: dm > REGRESSION_FLAG * 100 || dp > REGRESSION_FLAG * 100 };
  });
}

const f2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : 'n/a');
const sp = (x: number): string => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(1)}%` : 'n/a');

/** The markdown table of the milestone report. Columns are ms per frame; `total` is CPU+sync (the finished-frame time the tool can see). */
export function perfTable(rows: readonly PerfRow[]): string {
  const head = '| scene | column | frames (ref/cand) | ref median | cand median | delta | ref p95 | cand p95 | delta | flag |\n|---|---|---|---|---|---|---|---|---|---|';
  const body = rows.map((r) => `| ${r.scene} | ${r.column} | ${r.ref.n}/${r.cand.n} | ${f2(r.ref.median)} | ${f2(r.cand.median)} | ${sp(r.deltaMedianPct)} | ${f2(r.ref.p95)} | ${f2(r.cand.p95)} | ${sp(r.deltaP95Pct)} | ${r.flagged ? 'WORSE >10%' : ''} |`);
  return [head, ...body].join('\n');
}

// ---- the gallery ------------------------------------------------------------------------------------------------------------------------------

export const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface GalleryPair { shot: string; watch: string; file: string; label: string; ref: string | null; cand: string | null; diff: string | null; share: number | null }

/** Pairs every reference file with the candidate file of the same name; a file on one side only is a row with the other side empty. */
export function pairFiles(ref: ShotManifest | null, cand: ShotManifest | null, watchOf: (id: string) => string): GalleryPair[] {
  const ids: string[] = [];
  for (const m of [ref, cand]) for (const s of m?.shots ?? []) if (!ids.includes(s.id)) ids.push(s.id);
  const out: GalleryPair[] = [];
  for (const id of ids) {
    const r = ref?.shots.find((s) => s.id === id), c = cand?.shots.find((s) => s.id === id);
    const names: ShotFile[] = [];
    for (const f of [...(r?.files ?? []), ...(c?.files ?? [])]) if (!names.some((n) => n.name === f.name)) names.push(f);
    if (names.length === 0) out.push({ shot: id, watch: watchOf(id), file: '', label: `no frames (ref: ${r ? r.status + (r.why ? ' - ' + r.why : '') : 'absent'}; cand: ${c ? c.status + (c.why ? ' - ' + c.why : '') : 'absent'})`, ref: null, cand: null, diff: null, share: null });
    for (const f of names) {
      out.push({ shot: id, watch: watchOf(id), file: f.name, label: f.headingOffset !== null ? `heading +${f.headingOffset}` : `+${f.atMs} ms`, ref: r?.files.some((x) => x.name === f.name) ? f.name : null, cand: c?.files.some((x) => x.name === f.name) ? f.name : null, diff: null, share: null });
    }
  }
  return out;
}

export function galleryHtml(title: string, refLabel: string, candLabel: string, pairs: readonly GalleryPair[], refDir: string, candDir: string, diffDir: string, notes: readonly string[]): string {
  const rows: string[] = [];
  let last = '';
  for (const p of pairs) {
    if (p.shot !== last) { rows.push(`<h2>${esc(p.shot)}</h2><p class="watch">${esc(p.watch)}</p>`); last = p.shot; }
    const img = (dir: string, f: string | null, alt: string): string => (f ? `<a href="${esc(dir)}/${esc(f)}"><img src="${esc(dir)}/${esc(f)}" alt="${esc(alt)}" loading="lazy"></a>` : `<div class="none">${esc(alt)}: none</div>`);
    const dif = p.diff ? img(diffDir, p.diff, 'diff') : '<div class="none">no diff</div>';
    rows.push(`<div class="row"><div class="cap">${esc(p.label)}${p.share === null ? '' : ` &middot; ${(p.share * 100).toFixed(2)}% of pixels differ by more than 16/255`}</div><div class="trio"><figure>${img(refDir, p.ref, 'reference')}<figcaption>${esc(refLabel)}</figcaption></figure><figure>${img(candDir, p.cand, 'candidate')}<figcaption>${esc(candLabel)}</figcaption></figure><figure>${dif}<figcaption>diff (red over the threshold)</figcaption></figure></div></div>`);
  }
  return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>body{font:14px system-ui,sans-serif;background:#111;color:#ddd;margin:16px}h1{font-size:20px}h2{margin:28px 0 2px;font-size:16px;border-top:1px solid #333;padding-top:12px}.watch{margin:0 0 8px;color:#9ab}.row{margin-bottom:14px}.cap{color:#fc8;margin-bottom:4px}.trio{display:flex;gap:8px;flex-wrap:wrap}figure{margin:0;flex:1 1 30%;min-width:300px}img{width:100%;height:auto;display:block;background:#000}figcaption{font-size:12px;color:#999}.none{padding:40px 8px;background:#222;color:#888;text-align:center}ul{color:#bbb}</style></head><body><h1>${esc(title)}</h1><ul>${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>${rows.join('\n')}</body></html>\n`;
}

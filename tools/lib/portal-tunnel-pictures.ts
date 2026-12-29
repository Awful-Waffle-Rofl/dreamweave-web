/**
 * Judge the pictures of a screen recording around a portal tunnel (tools/portal-tunnel-proof.ts): is there a black, white or stale picture?
 * Mean brightness finds black and white. A stale (or otherwise wrong) picture is a short excursion: a run of up to BLIP_RUN pictures that differs from the
 * picture before it AND the one after it while those two agree (A-B-A). Motion does not score: there the two ends differ more than the middle does.
 * Only the middle of each picture is judged (CROP): Firefox's profiler pictures the whole window, whose white toolbar kept a black page above BLACK_LUMA.
 */
import jpeg from 'jpeg-js';

export const THUMB_WIDTH = 48;
export const THUMB_HEIGHT = 27;
/** Mean brightness (0-255) at or under which a picture reads as black, and at or over which as white. */
export const BLACK_LUMA = 5;
export const WHITE_LUMA = 245;
/** An excursion of this many grey levels (mean over the thumbnail) is a wrong picture. */
export const BLIP_LEVEL = 12;
export const BLIP_RUN = 3;
/** The part of a picture that is judged, as fractions: clear of the browser's toolbar and the HUD along the top. */
export const CROP = { left: 0.05, right: 0.95, top: 0.2, bottom: 0.9 };

/** One picture, reduced: `t` in epoch ms, its mean brightness and a small grey thumbnail. */
export interface PictureStat { t: number; luma: number; thumb: Uint8Array; magenta: number }

export function pictureStat(t: number, jpegBase64: string): PictureStat {
  const img = jpeg.decode(Buffer.from(jpegBase64, 'base64'), { useTArray: true });
  const sum = new Float64Array(THUMB_WIDTH * THUMB_HEIGHT), count = new Uint32Array(THUMB_WIDTH * THUMB_HEIGHT);
  let total = 0, magenta = 0;
  const x0 = Math.floor(img.width * CROP.left), x1 = Math.floor(img.width * CROP.right), y0 = Math.floor(img.height * CROP.top), y1 = Math.floor(img.height * CROP.bottom);
  for (let y = y0; y < y1; y++) {
    const row = Math.floor(((y - y0) * THUMB_HEIGHT) / (y1 - y0)) * THUMB_WIDTH;
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * 4;
      const luma = 0.2126 * img.data[i]! + 0.7152 * img.data[i + 1]! + 0.0722 * img.data[i + 2]!;
      const cell = row + Math.floor(((x - x0) * THUMB_WIDTH) / (x1 - x0));
      sum[cell]! += luma;
      count[cell]!++;
      total += luma;
      if (img.data[i]! > 180 && img.data[i + 1]! < 80 && img.data[i + 2]! > 180) magenta++;
    }
  }
  return { t, magenta: magenta / ((x1 - x0) * (y1 - y0)), luma: total / ((x1 - x0) * (y1 - y0)), thumb: Uint8Array.from(sum, (s, c) => Math.round(s / Math.max(1, count[c]!))) };
}

export function thumbDistance(a: Uint8Array, b: Uint8Array): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i]! - b[i]!);
  return d / a.length;
}

export interface Judged {
  /** Pictures inside the window. */
  pictures: number;
  minLuma: number | null;
  maxLuma: number | null;
  /** The black, white and excursion pictures, as indices into the pictures given. */
  black: number[];
  white: number[];
  blips: number[];
  /** The largest excursion score seen in the window, flagged or not (grey levels). */
  worstBlip: number;
}

/** Judge the pictures whose time lies in [from, to]; their neighbours may lie outside it. `pictures` in time order. */
export function judgePictures(pictures: readonly PictureStat[], from: number, to: number): Judged {
  const inside = (i: number): boolean => pictures[i]!.t >= from && pictures[i]!.t <= to;
  const out: Judged = { pictures: 0, minLuma: null, maxLuma: null, black: [], white: [], blips: [], worstBlip: 0 };
  const blips = new Set<number>();
  for (let i = 0; i < pictures.length; i++) {
    if (inside(i)) {
      const { luma } = pictures[i]!;
      out.pictures++;
      out.minLuma = Math.round(Math.min(out.minLuma ?? luma, luma));
      out.maxLuma = Math.round(Math.max(out.maxLuma ?? luma, luma));
      if (luma <= BLACK_LUMA) out.black.push(i);
      if (luma >= WHITE_LUMA) out.white.push(i);
    }
    for (let run = 1; run <= BLIP_RUN && i > 0 && i + run < pictures.length; run++) {
      const before = pictures[i - 1]!.thumb, after = pictures[i + run]!.thumb;
      let near = Infinity, seen = false;
      for (let m = i; m < i + run; m++) {
        near = Math.min(near, thumbDistance(before, pictures[m]!.thumb), thumbDistance(pictures[m]!.thumb, after));
        seen ||= inside(m);
      }
      if (!seen) continue;
      const score = near - thumbDistance(before, after);
      if (score > out.worstBlip) out.worstBlip = score;
      if (score > BLIP_LEVEL) for (let m = i; m < i + run; m++) if (inside(m)) blips.add(m);
    }
  }
  out.blips = [...blips].sort((a, b) => a - b);
  out.worstBlip = Math.round(out.worstBlip * 10) / 10;
  return out;
}

/** A picture with more than this fraction of its judged part magenta shows the worker's end-of-tunnel paint (tools/lib/portal-tunnel-hooks.ts). */
export const MAGENTA_FRACTION = 0.2;

/** One case of the proof, reduced to what the verdict needs. */
export interface CaseResult { arm: string; case: string; wrong: boolean; magenta: number }

export function caseWrong(start: Judged, whole: Judged, magenta: number): boolean {
  return start.black.length + start.white.length + start.blips.length + whole.black.length + whole.white.length + magenta > 0;
}

/**
 * The tool's verdict. `off`, `on`, `default` and `early` (the overlay forced into view before the worker has drawn) must have no wrong case; `noclear`, the
 * positive control (forced early, and the worker's clear defeated), must show magenta; and every arm with a worker must have painted its canvas at least once, or
 * the magenta check saw nothing because there was nothing to see. `on` cases with no `noclear` case prove nothing (`needsControl` false: a measuring run).
 */
export function proofVerdict(cases: readonly CaseResult[], painted: Readonly<Record<string, number>>, needsControl = true): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  for (const arm of ['off', 'on', 'default', 'early', 'noclear']) {
    const all = cases.filter((c) => c.arm === arm);
    if (!all.length) continue;
    const bad = all.filter((c) => c.wrong);
    const magenta = all.filter((c) => c.magenta > 0).length;
    const painting = arm !== 'off';
    const failed = arm === 'noclear' ? magenta === 0 : bad.length > 0 || (painting && !(painted[arm]! > 0));
    ok &&= !failed;
    lines.push(`${arm}: ${bad.length} of ${all.length} cases wrong (${magenta} with magenta)${bad.length ? ` [${bad.map((c) => c.case).join(', ')}]` : ''}${painting ? `; painted ${painted[arm] ?? 0} times` : ''} -> ${
      arm === 'noclear' ? (failed ? 'CONTROL PASSED, so the check proves nothing' : 'control fails, as it must') : failed ? 'FAIL' : 'PASS'}`);
  }
  if (!cases.some((c) => c.arm === 'on')) { ok = false; lines.push('on: no cases at all'); }
  else if (needsControl && !cases.some((c) => c.arm === 'noclear')) { ok = false; lines.push('no control run, verdict not proven'); }
  return { ok, lines };
}

/** The overlay canvas's one-pixel reading after a case still holds something: its alpha is not 0. Null (no canvas) holds nothing. */
export function canvasHolds(holds: unknown): boolean {
  return typeof holds === 'string' && holds.includes(',') && Number(holds.split(',')[3]) !== 0;
}

/** The `--flags` on a command line that the tool does not know: it refuses to run with one, so a mistyped or missing option is never silently dropped. */
export function unknownFlags(argv: readonly string[], known: readonly string[]): string[] {
  return argv.filter((a) => a.startsWith('--') && !known.includes(a));
}

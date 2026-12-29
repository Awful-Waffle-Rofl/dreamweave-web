/** tools/lib/portal-tunnel-pictures.ts on pictures a real JPEG encoder made: it flags black, white and a stale picture, and does not flag motion. */
import jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { canvasHolds, caseWrong, judgePictures, pictureStat, proofVerdict, unknownFlags, type PictureStat } from '../tools/lib/portal-tunnel-pictures.ts';

const WIDTH = 480, HEIGHT = 270;

/** A picture of a bright bar at `at` (0-1 across) on a grey ground, or a flat picture of one grey level. */
function picture(t: number, at: number | { flat: number }): PictureStat {
  const data = new Uint8Array(WIDTH * HEIGHT * 4).fill(255);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const level = typeof at === 'number' ? (x >= at * WIDTH && x < at * WIDTH + 96 ? 220 : 60) : at.flat;
      data.fill(level, (y * WIDTH + x) * 4, (y * WIDTH + x) * 4 + 3);
    }
  }
  return pictureStat(t, Buffer.from(jpeg.encode({ data, width: WIDTH, height: HEIGHT }, 50).data).toString('base64'));
}

const moving = (): PictureStat[] => Array.from({ length: 10 }, (_, i) => picture(i * 16, i * 0.05));

describe('judgePictures', () => {
  it('steady motion passes', () => {
    const j = judgePictures(moving(), 0, 200);
    expect([j.pictures, j.black, j.white, j.blips]).toEqual([10, [], [], []]);
  });

  it('a black picture and a white one are flagged, by brightness and as excursions', () => {
    const black = moving();
    black[4] = picture(64, { flat: 0 });
    expect(judgePictures(black, 0, 200)).toMatchObject({ black: [4], blips: [4] });
    const white = moving();
    white[4] = picture(64, { flat: 255 });
    expect(judgePictures(white, 0, 200)).toMatchObject({ white: [4], blips: [4] });
  });

  it('a black page under a white toolbar, as Firefox pictures it, is black', () => {
    const data = new Uint8Array(WIDTH * HEIGHT * 4);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    data.fill(255, 0, Math.round(HEIGHT * 0.12) * WIDTH * 4);
    const p = pictureStat(0, Buffer.from(jpeg.encode({ data, width: WIDTH, height: HEIGHT }, 50).data).toString('base64'));
    expect(judgePictures([p], 0, 1).black).toEqual([0]);
  });

  it('a stale picture from elsewhere, held for two pictures, is flagged', () => {
    const p = moving();
    p[4] = picture(64, 0.7);
    p[5] = picture(80, 0.7);
    expect(judgePictures(p, 0, 200).blips).toEqual([4, 5]);
  });

  it('only pictures inside the window are judged', () => {
    const p = moving();
    p[8] = picture(128, { flat: 0 });
    expect(judgePictures(p, 0, 100)).toMatchObject({ pictures: 7, black: [], blips: [] });
  });
});

describe('the magenta paint and the verdict', () => {
  it('reads a painted canvas as magenta and a tunnel as not', () => {
    const data = new Uint8Array(WIDTH * HEIGHT * 4).fill(255);
    for (let i = 1; i < data.length; i += 4) data[i] = 0;
    const painted = pictureStat(0, Buffer.from(jpeg.encode({ data, width: WIDTH, height: HEIGHT }, 50).data).toString('base64'));
    expect(painted.magenta).toBeGreaterThan(0.95);
    expect(picture(0, 0.3).magenta).toBe(0);
  });

  it('a case is wrong for a black, white or excursion at the start, black or white anywhere, or magenta anywhere', () => {
    const ok = judgePictures(moving(), 0, 200);
    expect(caseWrong(ok, ok, 0)).toBe(false);
    expect(caseWrong(ok, ok, 1)).toBe(true);
    expect(caseWrong({ ...ok, blips: [1] }, ok, 0)).toBe(true);
    expect(caseWrong(ok, { ...ok, black: [1] }, 0)).toBe(true);
    expect(caseWrong(ok, { ...ok, blips: [1] }, 0)).toBe(false);
  });

  const c = (arm: string, wrong: boolean, magenta = 0) => ({ arm, case: 'x', wrong, magenta });
  it('passes only when off, on and early are clean, they painted, and the defeated clear showed magenta', () => {
    const control = c('noclear', true, 2), early = c('early', false);
    const good = [c('off', false), c('on', false), early, control];
    const painted = { on: 3, early: 3, noclear: 3 };
    expect(proofVerdict(good, painted).ok).toBe(true);
    expect(proofVerdict([c('off', false), c('on', true), early, control], painted).ok).toBe(false);
    expect(proofVerdict([c('off', true), c('on', false), early, control], painted).ok).toBe(false);
    expect(proofVerdict([c('off', false), c('on', false), c('early', true), control], painted).ok).toBe(false);
    expect(proofVerdict([c('off', false), c('on', false), early, c('noclear', true, 0)], painted).ok, 'a control with no magenta proves nothing').toBe(false);
    expect(proofVerdict(good, { ...painted, on: 0 }).ok).toBe(false);
    expect(proofVerdict([c('off', false)], {}).ok).toBe(false);
    const noControl = [c('off', false), c('on', false)];
    expect(proofVerdict(noControl, painted).lines, 'nothing showed that the check can fail').toContain('no control run, verdict not proven');
    expect(proofVerdict(noControl, painted).ok).toBe(false);
    expect(proofVerdict(noControl, painted, false).ok, 'a measuring run judges without one').toBe(true);
  });

  it('a canvas holds something after a case only if its alpha is not 0', () => {
    expect([canvasHolds('0,0,0,0'), canvasHolds(null), canvasHolds('SecurityError')]).toEqual([false, false, false]);
    expect([canvasHolds('255,0,255,255'), canvasHolds('0,0,0,255')]).toEqual([true, true]);
  });

  it('names every option the tool does not know', () => {
    expect(unknownFlags(['--out', 'x', '--towns', 'a,b', '--measure'], ['--out', '--measure'])).toEqual(['--towns']);
    expect(unknownFlags(['--out', 'x'], ['--out'])).toEqual([]);
  });
});

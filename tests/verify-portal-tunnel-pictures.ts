/** tools/lib/portal-tunnel-pictures.ts on pictures a real JPEG encoder made: it flags black, white and a stale picture, and does not flag motion. */
import jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { judgePictures, pictureStat, type PictureStat } from '../tools/lib/portal-tunnel-pictures.ts';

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
    p[4] = picture(64, 0.8);
    p[5] = picture(80, 0.8);
    expect(judgePictures(p, 0, 200).blips).toEqual([4, 5]);
  });

  it('only pictures inside the window are judged', () => {
    const p = moving();
    p[8] = picture(128, { flat: 0 });
    expect(judgePictures(p, 0, 100)).toMatchObject({ pictures: 7, black: [], blips: [] });
  });
});

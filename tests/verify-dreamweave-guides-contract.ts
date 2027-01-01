/** Guides & news: the pure rules over the guide list (dreamweave/guides/contract.ts). */
import { describe, expect, it } from 'vitest';
import { clipLength, guideForLevel, videoLength, type GuideList, type GuideVideo } from '../packages/renderer/src/dreamweave/guides/contract.js';

const video = (id: string, levelMin: number | null, levelMax: number | null): GuideVideo =>
  ({ id, title: id, levelMin, levelMax, seconds: 60, date: '2026-12-01', thumb: '', url: '', read: null });
const list: GuideList = {
  v: 1,
  series: [
    { id: 'patches', videos: [video('patch', 0, 300)] },
    { id: 'levels', videos: [video('start', 0, 0), video('one', 1, 10), video('ten', 10, 20), video('odd', null, null), video('sixty', 60, 70)] },
  ],
};

describe('guideForLevel', () => {
  it.each([[1, 'one'], [9, 'one'], [10, 'ten'], [19, 'ten'], [60, 'sixty'], [69, 'sixty']])('level %i is shown "%s"', (level, id) => {
    expect(guideForLevel(list, level)?.id).toBe(id);
  });
  it.each([0, 20, 59, 70, 275])('level %i has no guide', (level) => {
    expect(guideForLevel(list, level)).toBeNull();
  });
  it('has no guide without the series', () => {
    expect(guideForLevel({ v: 1, series: [] }, 5)).toBeNull();
  });
});

describe('lengths', () => {
  it.each([[247, '4:07'], [1274, '21:14'], [3750, '1:02:30'], [5, '0:05'], [-3, '0:00']])('%i s is "%s"', (s, text) => {
    expect(videoLength(s)).toBe(text);
  });
  it.each([[23, '23 sec'], [59.4, '59 sec'], [59.6, '1:00'], [72, '1:12'], [0, '1 sec']])('a %d s clip reads "%s"', (s, text) => {
    expect(clipLength(s)).toBe(text);
  });
});

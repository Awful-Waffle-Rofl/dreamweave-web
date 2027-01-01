/**
 * Dev pages only: a made-up guide list and clip set for the Guides & news parts of the front door. Thumbnails are asked of
 * `/dev-thumbs/<id>.jpg` and the clip's files of `/guides/v1/`; put pictures there or they stay empty.
 */
import type { ClipSet, GuideList, GuideVideo } from '../../guides/contract.js';
import type { GuideSource } from '../../guides/guideList.js';

const video = (id: string, title: string, seconds: number, over: Partial<GuideVideo> = {}): GuideVideo => ({
  id, title, seconds, levelMin: null, levelMax: null, date: '2026-12-27', thumb: `/dev-thumbs/${id}.jpg`,
  url: `https://www.youtube.com/watch?v=${id}`, read: null, ...over,
});
const level = (id: string, title: string, seconds: number, levelMin: number, levelMax: number): GuideVideo => video(id, title, seconds, { levelMin, levelMax });
const patch = (id: string, title: string, seconds: number, date: string): GuideVideo => video(id, title, seconds, { date, read: 'https://wiki.acdreamweave.com/' });

const list: GuideList = {
  v: 1,
  series: [
    {
      id: 'levels', videos: [
        level('olNp8lPEo_w', 'Getting started', 247, 0, 0), level('hd1yMHUNMFU', 'Movement, combat and basic mechanics', 1274, 1, 10),
        level('DEF7MwlcfLo', 'Quests, travel, class abilities', 1681, 10, 20), level('Bl2I8hs5zwY', 'Recklessness, tusks, mule', 1494, 20, 30),
        level('7tHFnPiDM5g', 'Automations', 1514, 30, 40), level('pjDlMU-E09c', 'The quest tracker', 1938, 40, 50),
        level('ytX38Q3zKXE', 'Threads, World Event, item magic', 1861, 50, 60), level('OCVmUq-IfKE', 'Lucky Gold Letters, Frenzy, Threads', 1964, 60, 70),
      ],
    },
    { id: 'features', videos: [video('mEd9yVlaUnY', 'The Drift Network', 372), video('ncGBdYtU_CA', 'The mule market', 298), video('wrwWiMOhsNk', 'World Events', 341)] },
    {
      id: 'patches', videos: [
        patch('N5AUxEN3toE', 'Web client, fellows, seasonal events', 240, '2026-12-27'), patch('jegyBCxQBGQ', 'Drift Tusker Den', 253, '2026-12-24'),
        patch('sc8Z_Db9g3A', 'Mule fights', 274, '2026-12-18'), patch('vJaBB67n0Tk', "Drifted Curator and T'thuun", 293, '2026-12-04'),
        patch('R37hfCFMyeQ', 'The Allegiance Gauntlet', 326, '2026-11-27'), patch('iy5GMh6n36Q', 'The Drift Harbinger', 271, '2026-11-20'),
      ],
    },
  ],
};

const clips: ClipSet = {
  v: 1,
  clips: [{ id: 'getting-started', lead: 'New to DreamWeave', text: 'Getting started', file: `${'a'.repeat(64)}.mp4`, poster: `${'a'.repeat(64)}.jpg`, seconds: 247, video: 'olNp8lPEo_w', at: 0, when: { on: 'none' } }],
};

export const devGuides: { source: GuideSource; clips(): Promise<ClipSet> } = {
  source: {
    cached: () => list,
    load: () => Promise.resolve(list),
    thumbnail: async (v) => { const r = await fetch(v.thumb); return r.ok ? r.blob() : null; },
  },
  clips: () => Promise.resolve(clips),
};

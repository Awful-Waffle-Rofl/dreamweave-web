/**
 * BUG.paperdoll-copies-combat-stance — the paperdoll cloned the live
 * player model, pose included, so after a re-render (e.g. refocusing the
 * window) the doll stood in combat stance. Retail gmPaperDollUI::
 * RedressCreature @ 004a3bc0 makes a fresh object and holds frame 1 of
 * m_didAnimation (0x10000005 PaperDollAnimation; Olthoi 0x10000011 /
 * Olthoi Acid 0x10000013 via UpdateForRace @ 004a3ed0).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import { resolve } from 'node:path';
import {
  ChargenAnimationEnum, PaperdollPoser, paperdollAnimationEnum, paperdollFrameIndex,
  HERITAGE_OLTHOI, HERITAGE_OLTHOI_ACID, CHARGEN_ANIMATION_DIDS,
} from '../packages/renderer/src/ui/ChargenViewAnimation.js';
import { openDat as openTestDat } from './_harness/dat.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';

const PORTAL = resolve(__dirname, '..', 'dat/client_portal.dat');
const hasDat = fs.existsSync(PORTAL);

describe('paperdoll animation choice (no DAT)', () => {
  it('humans and the other heritages use PaperDollAnimation; Olthoi use their own', () => {
    expect(paperdollAnimationEnum(1)).toBe(ChargenAnimationEnum.PaperDollAnimation);
    expect(paperdollAnimationEnum(9)).toBe(ChargenAnimationEnum.PaperDollAnimation);
    expect(paperdollAnimationEnum(HERITAGE_OLTHOI)).toBe(ChargenAnimationEnum.CharGenOlthoiAnimation);
    expect(paperdollAnimationEnum(HERITAGE_OLTHOI_ACID)).toBe(ChargenAnimationEnum.CharGenOlthoiAcidAnimation);
  });
  it('holds low frame 1, clamped for a one-frame animation', () => {
    expect(paperdollFrameIndex(30)).toBe(1);
    expect(paperdollFrameIndex(1)).toBe(0);
  });
  it('without a portal DAT the poser has no frames (the view is then not drawn)', () => {
    expect(new PaperdollPoser(null).framesFor(1)).toBeNull();
  });
});

describe.skipIf(!hasDat)('paperdoll pose from the DAT', () => {
  let db: DatDatabase;
  beforeAll(() => { db = openTestDat('dat/client_portal.dat'); });

  it('resolves PaperDollAnimation through DidMapper 0x25000010', () => {
    expect(new PaperdollPoser(db).animationDid(1)).toBe(CHARGEN_ANIMATION_DIDS[ChargenAnimationEnum.PaperDollAnimation]);
  });

  it('framesFor is PaperDollAnimation frame 1 (the held doll frame), not a live pose', () => {
    const did = new PaperdollPoser(db).animationDid(1);
    const anim = new Animation(new DatReader(db.getFileData(did)!));
    const frames = new PaperdollPoser(db).framesFor(1);
    expect(frames).not.toBeNull();
    expect(frames).toBe(anim.partFrames[paperdollFrameIndex(anim.numFrames)].frames.length ? frames : null);
    expect(frames!.length).toBe(anim.numParts);
    const want = anim.partFrames[paperdollFrameIndex(anim.numFrames)].frames[0];
    expect(frames![0].origin.x).toBeCloseTo(want.origin.x, 5);
    expect(frames![0].origin.y).toBeCloseTo(want.origin.y, 5);
    expect(frames![0].origin.z).toBeCloseTo(want.origin.z, 5);
    expect(frames![0].orientation.w).toBeCloseTo(want.orientation.w, 5);
  });
});

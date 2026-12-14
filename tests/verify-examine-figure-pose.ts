/**
 * BUG.examine-copies-live-pose — the examine viewport cloned the live
 * world mesh, pose included, so a player examined mid-run (or mid-attack)
 * showed that frame. Retail BasicCreatureExamineUI::Init @ 004ab9c0 shows
 * CPhysicsObj::makeObject(obj): a fresh object in its motion table's
 * default state (defaultStyle / styleDefaults), none of the live motion.
 * acgl2 poses the figure with the frames `ExamineFigurePoser.restFrames` gives.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { ExamineFigurePoser, defaultCycleAnim, startFrameIndex } from '../packages/renderer/src/ui/ExamineFigurePose.js';
import { openDat as openTestDat } from './_harness/dat.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { MotionTable } from '../packages/dat-parser/src/file-types/MotionTable.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';

const PORTAL = resolve(__dirname, '..', 'dat/client_portal.dat');
const hasDat = fs.existsSync(PORTAL);

/** The human motion table (players). */
const HUMAN_MTABLE = 0x09000001;
/** AC MotionStance.NonCombat / MotionCommand.Ready. */
const NON_COMBAT = 0x8000003d;
const READY = 0x41000003;

describe('examine figure rest frame (no DAT)', () => {
  it('starts on the low frame, or the resolved high frame when playing backwards', () => {
    expect(startFrameIndex({ animId: 1, lowFrame: 0, highFrame: -1, framerate: 30 }, 40)).toBe(0);
    expect(startFrameIndex({ animId: 1, lowFrame: 5, highFrame: -1, framerate: 30 }, 40)).toBe(5);
    expect(startFrameIndex({ animId: 1, lowFrame: 0, highFrame: -1, framerate: -30 }, 40)).toBe(39);
    expect(startFrameIndex({ animId: 1, lowFrame: 50, highFrame: 60, framerate: 30 }, 40)).toBe(39);
  });
  it('without a portal DAT the poser has no rest frames (the figure then stands at the frames the host has)', () => {
    expect(new ExamineFigurePoser(null).restFrames(HUMAN_MTABLE)).toBeNull();
    expect(new ExamineFigurePoser(null).restFrames(0)).toBeNull();
  });
});

describe.skipIf(!hasDat)('examine figure pose from the DAT', () => {
  let db: DatDatabase;
  beforeAll(() => { db = openTestDat('dat/client_portal.dat'); });

  it('the human table defaults to NonCombat / Ready', () => {
    const table = new MotionTable(new DatReader(db.getFileData(HUMAN_MTABLE)!));
    expect(table.defaultStyle >>> 0).toBe(NON_COMBAT);
    expect(table.styleDefaults.get(table.defaultStyle)! >>> 0).toBe(READY);
    expect(defaultCycleAnim(table)).not.toBeNull();
  });

  it('the rest frames are the default cycle\'s first frame, one per part', () => {
    const table = new MotionTable(new DatReader(db.getFileData(HUMAN_MTABLE)!));
    const animData = defaultCycleAnim(table)!;
    const anim = new Animation(new DatReader(db.getFileData(animData.animId)!));
    const frames = new ExamineFigurePoser(db).restFrames(HUMAN_MTABLE)!;
    expect(frames).toEqual(anim.partFrames[startFrameIndex(animData, anim.numFrames)].frames);
    expect(frames).toHaveLength(anim.numParts);
  });

  it('two examines of the same table land on the same frames whatever the world is doing', () => {
    const poser = new ExamineFigurePoser(db);
    const a = poser.restFrames(HUMAN_MTABLE)!, b = poser.restFrames(HUMAN_MTABLE)!;
    expect(b).toBe(a);
    expect(new ExamineFigurePoser(db).restFrames(HUMAN_MTABLE)!.map((f) => [f.origin.x, f.origin.y, f.origin.z, f.orientation.w])).toEqual(a.map((f) => [f.origin.x, f.origin.y, f.origin.z, f.orientation.w]));
  });

  it('a motion table the dat does not have gives none', () => {
    expect(new ExamineFigurePoser(db).restFrames(0x09ffffff)).toBeNull();
  });
});

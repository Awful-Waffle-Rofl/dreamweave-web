/**
 * @ac/world-geom records/ does not touch three.js: `three` is mocked with a factory that throws, so importing a record
 * fails loudly if any import path reaches three. Records are imported by deep path (`@ac/world-geom/records/<name>.js`).
 */
import { describe, it, expect, vi } from 'vitest';
import { repoRoot, threeImporters } from '../tools/three-import-count.ts';

vi.mock('three', () => { throw new Error('@ac/world-geom/records must not import three'); });

import { ObjectRecord, ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';

describe('world-geom records: three-free', () => {
  it('a record resolves by deep path without three', () => {
    expect(new ObjectRecordStore().acquire(7)).toBeInstanceOf(ObjectRecord);
  });
  it('no source file under src/records imports three (static, deep, type-only, dynamic or require)', () => {
    // The counter reads the files itself (the hygiene ratchet bans test files that read packages/ source text).
    expect(threeImporters(repoRoot).filter((f) => f.startsWith('packages/world-geom/src/records/'))).toEqual([]);
  });
});

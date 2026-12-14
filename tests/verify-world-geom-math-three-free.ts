/**
 * @ac/world-geom math/ does not touch three.js: `three` is mocked with a factory that throws, so importing the module fails
 * loudly if any import path reaches three. This is the module's boundary check (alongside verify-world-geom-camera-three-free.ts).
 */
import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('three', () => { throw new Error('@ac/world-geom/math must not import three'); });

import { vec3, quat, mat4, box3, sphere } from '@ac/world-geom/math/index.js';

describe('world-geom math: three-free', () => {
  it('imports without three, and runs', () => {
    expect(vec3.length([3, 4, 0])).toBe(5);
    expect(Array.from(quat.identity(new Float64Array(4)))).toEqual([0, 0, 0, 1]);
    expect(Array.from(mat4.identity(new Float64Array(16))).slice(0, 5)).toEqual([1, 0, 0, 0, 0]);
    expect(box3.containsPoint([0, 0, 0, 1, 1, 1], [0.5, 0.5, 0.5])).toBe(true);
    expect(sphere.containsPoint([0, 0, 0, 1], [2, 0, 0])).toBe(false);
  });
  it('no source file under src/math names a three specifier (deep or type-only included)', () => {
    const dir = join(__dirname, '..', 'packages', 'world-geom', 'src', 'math');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(/['"`]three(?:\/[^'"`]*)?['"`]/.test(text), `${f} names a three specifier`).toBe(false);
    }
  });
});

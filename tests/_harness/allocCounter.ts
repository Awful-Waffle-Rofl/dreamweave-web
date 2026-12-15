import { Mat4, TestColor, Vec3 } from './testNode.js';
/**
 * Counts three.js math objects constructed while `fn` runs: a prototype setter on the first field each constructor
 * assigns (`Vector3.x`, `Color.r`, `Matrix4.elements`) counts the first assignment on each new instance. The setters are
 * removed again whatever `fn` throws. Used by the no-per-frame-allocation tests (water moon glint, sky capture).
 *
 * MATH OBJECTS ONLY: arrays, closures, plain objects and every other allocation are invisible to it, so a zero here
 * proves no Vector3, Color or Matrix4 was made, not that nothing was allocated. Pair it with identity checks on the
 * reused arrays (as the sky capture view's test does).
 */

export interface MadeCounts { vector3: number; color: number; matrix4: number }

const SLOTS: ReadonlyArray<readonly [object, string, keyof MadeCounts]> = [
  [Vec3.prototype, 'x', 'vector3'],
  [TestColor.prototype, 'r', 'color'],
  [Mat4.prototype, 'elements', 'matrix4'],
];

export function mathObjectsMadeBy(fn: () => unknown): MadeCounts {
  const made: MadeCounts = { vector3: 0, color: 0, matrix4: 0 };
  const stores: symbol[] = [];
  for (const [proto, key, kind] of SLOTS) {
    const store = Symbol(key);
    stores.push(store);
    type Slot = Record<symbol, unknown>;
    Object.defineProperty(proto, key, {
      configurable: true,
      get(this: Slot) { return this[store]; },
      set(this: Slot, v: unknown) { if (!(store in this)) made[kind]++; this[store] = v; },
    });
  }
  try { fn(); } finally {
    for (const [proto, key] of SLOTS) delete (proto as Record<string, unknown>)[key];
  }
  return made;
}

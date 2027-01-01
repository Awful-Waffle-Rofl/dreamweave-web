/**
 * Release check: the ready-made characters an environment names (the private realm of tools/playtest/realm exports AC_REALM_CHARACTERS, a JSON
 * file `{ characters: [{ key, account, password, name, access, level, mule }] }`). Pure apart from the reader passed in.
 */
import type { ResolvedSpec } from './lib.ts';

export interface ReadyCharacter { key: string; account: string; password: string; name: string; access: number; level: number; mule: boolean }

export const READY_ENV = 'AC_REALM_CHARACTERS';
/** ACE access levels: 4 Developer, 5 Admin. */
const STAFF_ACCESS = 4;

/** The file's characters; none when the variable is unset. A file that is named but unreadable or of another shape is an error. */
export function readReady(path: string | undefined, read: (path: string) => string): ReadyCharacter[] {
  if (!path) return [];
  const doc = JSON.parse(read(path)) as { characters?: unknown };
  if (!Array.isArray(doc.characters)) throw new Error(`${READY_ENV}: no "characters" list in ${path}`);
  return doc.characters.filter((c): c is ReadyCharacter => {
    const r = c as Partial<ReadyCharacter>;
    return typeof r.account === 'string' && typeof r.password === 'string' && typeof r.name === 'string' && typeof r.access === 'number' && typeof r.level === 'number';
  });
}

/**
 * The ready character for a spec, out of those not yet handed out, or null (then one is made). A staff spec takes the next staff one. A
 * plain spec takes a mule exactly when it asks for one, and the lowest level that is at least (and at most) what it asks for.
 */
export function pickReady(pool: readonly ReadyCharacter[], spec: ResolvedSpec): ReadyCharacter | null {
  if (spec.role === 'staff') return pool.find((c) => c.access >= STAFF_ACCESS) ?? null;
  if (spec.fresh) return null;
  const fit = pool.filter((c) => c.access < STAFF_ACCESS && !!c.mule === !!spec.mule && c.level >= (spec.level ?? 1) && c.level <= (spec.maxLevel ?? 275));
  return fit.sort((a, b) => a.level - b.level)[0] ?? null;
}

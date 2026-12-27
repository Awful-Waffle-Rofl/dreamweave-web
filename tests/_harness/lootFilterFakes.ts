/**
 * Fakes for the loot filter store and panel tests: a parser and a file reader that answer with the contract's LootFilterLoad
 * (dreamweave/autoplay/lootFilter.ts), so the tests do not depend on the .utl format. A file's text is "total,unusable,label",
 * or starts with BAD for a refused file.
 */
import type { LootFilterLoad } from '../../packages/renderer/src/dreamweave/autoplay/lootFilter.ts';

export const fakeParse = (name: string, text: string): LootFilterLoad => {
  if (text.startsWith('BAD')) return { ok: false, message: `${name} is not a VTank loot filter` };
  const [total, unusable, label] = text.split(',');
  return { ok: true, filter: { name, text, total: Number(total), unusable: Number(unusable), rules: [{ label, action: 'keep', match: {} }] } };
};

export const fakeRead = async (file: { name: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }): Promise<LootFilterLoad> =>
  fakeParse(file.name, new TextDecoder().decode(await file.arrayBuffer()));

export const fakeFilterFile = (name: string, text: string): { name: string; size: number; arrayBuffer(): Promise<ArrayBuffer> } => {
  const bytes = new TextEncoder().encode(text);
  return { name, size: bytes.length, arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer };
};

export const fakePrefs = (): { data: Map<string, string>; getItem(k: string): string | null; setItem(k: string, v: string): void } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } };
};

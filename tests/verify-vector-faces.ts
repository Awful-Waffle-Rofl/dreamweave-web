/**
 * Sharp text part 2: the dat font -> browser family table, the CSS stacks and the fallback-face loader
 * (packages/renderer/src/dreamweave/ui/vectorText/faces.ts). Nothing in the game calls faces.ts yet.
 *
 * The first block is pure. The second reads every 0x40 Font in client_portal.dat (skipped when the dat is
 * absent, as CI is) and checks the table against what the dat holds: every font maps, its character count matches
 * its family's signature, and the UI_ChatFonts names agree with the family.
 */
import { existsSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { loadDomWindow } from './_harness/dom.js';
import { ACFont } from '../packages/dat-parser/src/file-types/ACFont.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { loadUiChatFontsMapper } from '../packages/renderer/src/ui/ChatFont.ts';
import {
  BUNDLED_FACE_FAMILIES,
  FACE_LOAD_TIMEOUT_MS,
  FAMILY_CSS_STACK,
  FAMILY_NUM_CHARACTERS,
  FONT_DID_FAMILY,
  familyForFont,
  loadVectorFaces,
  type VectorFamily,
} from '../packages/renderer/src/dreamweave/ui/vectorText/faces.ts';

const FAMILIES = Object.keys(FAMILY_NUM_CHARACTERS) as VectorFamily[];
const SYSTEM_FIRST: Record<VectorFamily, string> = {
  palatino: 'Palatino Linotype',
  tahoma: 'Tahoma',
  stonehenge: 'Stonehenge',
  courier: 'Courier New',
  arial: 'Arial',
  times: 'Times New Roman',
  gulim: 'Gulim',
};

const GENERIC: Record<VectorFamily, string> = {
  palatino: 'serif',
  tahoma: 'sans-serif',
  stonehenge: 'serif',
  courier: 'monospace',
  arial: 'sans-serif',
  times: 'serif',
  gulim: 'sans-serif',
};

/** The family a UI_ChatFonts / font name implies, or null for a name that says none (Default, Default_Korean). */
function familyFromName(name: string): VectorFamily | null {
  if (/^(Chat_)?Palatino_?Linotype/.test(name)) return 'palatino';
  if (/^(Chat_)?Tahoma/.test(name)) return 'tahoma';
  if (/^Stonehenge/.test(name)) return 'stonehenge';
  if (/^(Chat_Courier_?New|Courier_New)/.test(name)) return 'courier';
  if (/^Chat_Arial/.test(name)) return 'arial';
  if (/^Chat_TimesNewRoman/.test(name)) return 'times';
  if (/^Gulim/.test(name)) return 'gulim';
  return null;
}

describe('familyForFont', () => {
  it('knows spot-checked DIDs from every family by the table', () => {
    expect(familyForFont(0x40000000)).toBe('palatino');
    expect(familyForFont(0x40000008)).toBe('tahoma');
    expect(familyForFont(0x40000024)).toBe('stonehenge');
    expect(familyForFont(0x40000031)).toBe('courier');
    expect(familyForFont(0x40000026)).toBe('arial');
    expect(familyForFont(0x40000032)).toBe('times');
    expect(familyForFont(0x40000023)).toBe('gulim');
  });

  it('trusts the table over a conflicting character count', () => {
    expect(familyForFont(0x40000000, { numCharacters: 1912 })).toBe('palatino');
  });

  it('falls back to the character count for a DID the table lacks, when the count names one family', () => {
    expect(familyForFont(0x40000099, { numCharacters: 1050 })).toBe('palatino');
    expect(familyForFont(0x40000099, { numCharacters: 1912 })).toBe('tahoma');
    expect(familyForFont(0x40000099, { numCharacters: 210 })).toBe('stonehenge');
    expect(familyForFont(0x40000099, { numCharacters: 1258 })).toBe('courier');
    expect(familyForFont(0x40000099, { numCharacters: 20609 })).toBe('gulim');
  });

  it('returns null when nothing identifies the font', () => {
    expect(familyForFont(0x40000099)).toBeNull();
    expect(familyForFont(0x40000099, {})).toBeNull();
    expect(familyForFont(0x40000099, { numCharacters: 7 })).toBeNull();
    expect(familyForFont(0x12345678, { numCharacters: 1050 })).toBe('palatino'); // count only: DID range is not checked
  });

  it('returns null for 1419 on an unknown DID: Arial and Times share it', () => {
    expect(familyForFont(0x40000099, { numCharacters: 1419 })).toBeNull();
  });

  it('table holds 49 fonts, with no DID outside 0x40000000-0x40000032', () => {
    expect(FONT_DID_FAMILY.size).toBe(49);
    for (const did of FONT_DID_FAMILY.keys()) {
      expect(did).toBeGreaterThanOrEqual(0x40000000);
      expect(did).toBeLessThanOrEqual(0x40000032);
    }
    for (const f of FAMILIES) expect([...FONT_DID_FAMILY.values()]).toContain(f);
  });
});

describe('FAMILY_CSS_STACK', () => {
  it.each(FAMILIES)('%s: system face first, a generic family last', (family) => {
    const parts = FAMILY_CSS_STACK[family].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
    expect(parts[0]).toBe(SYSTEM_FIRST[family]);
    expect(parts[parts.length - 1]).toBe(GENERIC[family]);
  });

  it('every non-Gulim stack names exactly one bundled face, between the system face and the generic', () => {
    for (const f of FAMILIES.filter((x) => x !== 'gulim')) {
      const parts = FAMILY_CSS_STACK[f].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
      expect(parts.length).toBe(3);
      expect(BUNDLED_FACE_FAMILIES).toContain(parts[1]);
    }
  });

  it('Gulim names no bundled face', () => {
    const parts = FAMILY_CSS_STACK.gulim.split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
    for (const p of parts) expect(BUNDLED_FACE_FAMILIES).not.toContain(p);
    expect(parts).toContain('Malgun Gothic');
  });

  it('every bundled face is used by one stack', () => {
    const all = FAMILIES.map((f) => FAMILY_CSS_STACK[f]).join(',');
    for (const b of BUNDLED_FACE_FAMILIES) expect(all).toContain(`'${b}'`);
  });
});

describe('loadVectorFaces', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let win: any;
  beforeAll(async () => {
    win = await loadDomWindow();
  });

  it('injects one @font-face rule per bundled face, once, however often it is called', async () => {
    const doc: Document = win.document;
    const a = loadVectorFaces(doc);
    const b = loadVectorFaces(doc);
    expect(b).toBe(a);
    await a;
    await loadVectorFaces(doc);
    const styles = doc.querySelectorAll('style#dw-vector-faces');
    expect(styles.length).toBe(1);
    const css = styles[0].textContent ?? '';
    expect((css.match(/@font-face/g) ?? []).length).toBe(BUNDLED_FACE_FAMILIES.length);
    for (const name of BUNDLED_FACE_FAMILIES) expect(css).toContain(`font-family:'${name}'`);
    expect((css.match(/format\('woff2'\)/g) ?? []).length).toBe(BUNDLED_FACE_FAMILIES.length);
  });

  it('does not add a second style when one is already in the document', async () => {
    const doc: Document = (await loadDomWindow()).document;
    const pre = doc.createElement('style');
    pre.id = 'dw-vector-faces';
    doc.head.appendChild(pre);
    await loadVectorFaces(doc);
    expect(doc.querySelectorAll('style#dw-vector-faces').length).toBe(1);
  });

  it('resolves when document.fonts.load rejects', async () => {
    const doc: Document = (await loadDomWindow()).document;
    const asked: string[] = [];
    Object.defineProperty(doc, 'fonts', {
      configurable: true,
      value: { load: (spec: string) => { asked.push(spec); return Promise.reject(new Error('blocked')); } },
    });
    await expect(loadVectorFaces(doc)).resolves.toBeUndefined();
    expect(asked.length).toBe(BUNDLED_FACE_FAMILIES.length);
    for (const name of BUNDLED_FACE_FAMILIES) expect(asked.some((s) => s.includes(`'${name}'`))).toBe(true);
  });

  describe('a load that settles at once', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('leaves no pending timeout behind', async () => {
      vi.useFakeTimers();
      const doc: Document = (await loadDomWindow()).document;
      Object.defineProperty(doc, 'fonts', { configurable: true, value: { load: () => Promise.resolve() } });
      await loadVectorFaces(doc);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('a load that never settles', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('resolves once FACE_LOAD_TIMEOUT_MS has passed, and not before', async () => {
      vi.useFakeTimers();
      const doc: Document = (await loadDomWindow()).document;
      let asked = 0;
      Object.defineProperty(doc, 'fonts', { configurable: true, value: { load: () => { asked++; return new Promise(() => {}); } } });
      let done = false;
      const p = loadVectorFaces(doc).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(FACE_LOAD_TIMEOUT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(done).toBe(true);
      expect(asked).toBe(BUNDLED_FACE_FAMILIES.length);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('resolves when the document has no FontFaceSet', async () => {
    const doc: Document = (await loadDomWindow()).document;
    Object.defineProperty(doc, 'fonts', { configurable: true, value: undefined });
    await expect(loadVectorFaces(doc)).resolves.toBeUndefined();
  });
});

const hasPortalDat = existsSync(DAT_PATHS.portal);

describe.skipIf(!hasPortalDat)('against the real client_portal.dat', () => {
  const fonts: { did: number; font: ACFont; names: string[] }[] = [];

  beforeAll(() => {
    const db = openDat(DAT_PATHS.portal);
    const mapper = loadUiChatFontsMapper(db);
    const namesByDid = new Map<number, string[]>();
    for (const [e, n] of mapper?.client.enumToName ?? []) {
      const did = mapper!.client.enumToId.get(e);
      if (did) (namesByDid.get(did) ?? namesByDid.set(did, []).get(did)!).push(n);
    }
    for (const did of db.listFileIds(0x40)) {
      const data = db.getFileData(did);
      if (!data) continue;
      fonts.push({ did, font: ACFont.read(new DatReader(data)), names: namesByDid.get(did) ?? [] });
    }
  });

  it('holds the 49 Font objects the table covers, and no other', () => {
    expect(fonts.length).toBe(49);
    expect(new Set(fonts.map((f) => f.did))).toEqual(new Set(FONT_DID_FAMILY.keys()));
  });

  it('maps every font to a family whose character count matches the font', () => {
    for (const { did, font } of fonts) {
      const family = familyForFont(did, font);
      expect(family, `0x${did.toString(16)}`).not.toBeNull();
      expect(font.numCharacters, `0x${did.toString(16)} as ${family}`).toBe(FAMILY_NUM_CHARACTERS[family!]);
    }
  });

  it('every family is used, and the table agrees with the character-count fallback wherever the count is unambiguous', () => {
    const used = new Set<VectorFamily>();
    for (const { did, font } of fonts) {
      used.add(FONT_DID_FAMILY.get(did)!);
      if (font.numCharacters !== 1419) expect(familyForFont(0x7fffffff, font)).toBe(FONT_DID_FAMILY.get(did));
    }
    expect([...used].sort()).toEqual([...FAMILIES].sort());
  });

  it('the names UI_ChatFonts gives a font agree with its family', () => {
    let named = 0;
    for (const { did, names } of fonts) {
      for (const n of names) {
        const implied = familyFromName(n);
        if (!implied) continue;
        named++;
        expect(FONT_DID_FAMILY.get(did), `${n} (0x${did.toString(16)})`).toBe(implied);
      }
    }
    expect(named).toBeGreaterThan(30);
  });

  it('UI_ChatFonts names exactly 25 Chat_<Face>_<Size> fonts', () => {
    const chat = fonts.flatMap((f) => f.names.filter((n) => n.startsWith('Chat_')).map((n) => ({ did: f.did, n })));
    expect(chat.length).toBe(25);
  });
});

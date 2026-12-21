/**
 * Sharp text, part 2: which real browser font stands in for each dat bitmap font.
 *
 * In-game text is drawn from 0x40 Font objects in client_portal.dat (ACFont). Those are bitmaps and blur under
 * zoom. A later change draws the same text with browser fonts; this file is only the data that change needs:
 * the dat font -> family table, the CSS stack per family, and the loader for the bundled fallback faces.
 * VectorFontRenderer (via makeFontRenderer) is its caller.
 *
 * Owner decision (2026-12-20): system fonts first, bundled open-licence fallback. The bitmaps were made from
 * Windows faces (Palatino Linotype, Tahoma, Courier New, Arial, Times New Roman, Gulim), so each stack names
 * the system face first and the bundled face after it, then a generic family.
 *
 * Table checked against the end-of-retail client_portal.dat (49 Font objects); the dat test in
 * tests/verify-vector-faces.ts re-derives it every run it can open the dat.
 */

export type VectorFamily = 'palatino' | 'tahoma' | 'stonehenge' | 'courier' | 'arial' | 'times' | 'gulim';

/** Every 0x40 Font DID in the EoL client_portal.dat and the family it was drawn from. */
export const FONT_DID_FAMILY: ReadonlyMap<number, VectorFamily> = new Map<number, VectorFamily>([
  // Palatino Linotype (numCharacters 1050): 0x40000003 does not exist.
  [0x40000000, 'palatino'], [0x40000001, 'palatino'], [0x40000002, 'palatino'],
  [0x40000004, 'palatino'], [0x40000005, 'palatino'], [0x40000006, 'palatino'],
  [0x4000001c, 'palatino'], [0x40000025, 'palatino'],
  // Tahoma (1912). Several of these have no name in UI_ChatFonts; they were mapped by character count.
  [0x40000007, 'tahoma'], [0x40000008, 'tahoma'], [0x40000009, 'tahoma'], [0x4000000a, 'tahoma'],
  [0x4000000b, 'tahoma'], [0x4000000c, 'tahoma'], [0x4000000d, 'tahoma'],
  [0x40000019, 'tahoma'], [0x4000001b, 'tahoma'],
  // Stonehenge, the display face (210). Mostly unnamed; mapped by character count.
  [0x4000000e, 'stonehenge'], [0x4000000f, 'stonehenge'], [0x40000010, 'stonehenge'], [0x40000011, 'stonehenge'],
  [0x40000012, 'stonehenge'], [0x40000013, 'stonehenge'], [0x40000014, 'stonehenge'], [0x40000015, 'stonehenge'],
  [0x40000016, 'stonehenge'], [0x40000024, 'stonehenge'],
  // Courier New (1258), no border pixels.
  [0x4000001a, 'courier'], [0x4000001d, 'courier'], [0x4000001e, 'courier'], [0x4000001f, 'courier'],
  [0x40000020, 'courier'], [0x40000030, 'courier'], [0x40000031, 'courier'],
  // Arial (1419). Shares its count with Times New Roman, so only the UI_ChatFonts names separate the two.
  [0x40000026, 'arial'], [0x40000027, 'arial'], [0x40000028, 'arial'], [0x4000002e, 'arial'], [0x4000002f, 'arial'],
  // Times New Roman (1419).
  [0x4000002a, 'times'], [0x4000002b, 'times'], [0x4000002c, 'times'], [0x4000002d, 'times'], [0x40000032, 'times'],
  // Gulim (20609), no border pixels.
  [0x40000017, 'gulim'], [0x40000018, 'gulim'], [0x40000021, 'gulim'], [0x40000022, 'gulim'], [0x40000023, 'gulim'],
]);

/** numCharacters every font of a family carries in the EoL dat (Arial and Times share 1419). */
export const FAMILY_NUM_CHARACTERS: Readonly<Record<VectorFamily, number>> = {
  palatino: 1050,
  tahoma: 1912,
  stonehenge: 210,
  courier: 1258,
  arial: 1419,
  times: 1419,
  gulim: 20609,
};

/** Character counts that name exactly one family. 1419 is missing on purpose: Arial and Times both use it. */
const UNIQUE_COUNT_FAMILY: ReadonlyMap<number, VectorFamily> = (() => {
  const seen = new Map<number, VectorFamily | null>();
  for (const [family, n] of Object.entries(FAMILY_NUM_CHARACTERS) as [VectorFamily, number][]) {
    seen.set(n, seen.has(n) ? null : family);
  }
  const out = new Map<number, VectorFamily>();
  for (const [n, family] of seen) if (family) out.set(n, family);
  return out;
})();

/**
 * The family for a Font DID: the table first, then (for a DID the table lacks, such as a custom dat) the
 * character-count signature when it is unambiguous. null when neither knows it.
 */
export function familyForFont(did: number, font?: { numCharacters?: number }): VectorFamily | null {
  const known = FONT_DID_FAMILY.get(did >>> 0);
  if (known) return known;
  const n = font?.numCharacters;
  return typeof n === 'number' ? UNIQUE_COUNT_FAMILY.get(n) ?? null : null;
}

/** A bundled fallback face: the @font-face name the CSS stacks use, and its file. */
interface BundledFace {
  readonly family: string;
  readonly url: string;
}

/**
 * The bundled fallbacks. Each URL is a literal `new URL('<string>', import.meta.url)`: Vite only emits an asset
 * referenced that way, and tools/check-built-assets.mjs fails the image build when a font is not emitted.
 * Licences sit beside the files (fonts/OFL-*.txt, fonts/GUST-*.txt); fonts/SOURCES.txt records where each came from.
 * Gulim has no bundled face (no open-licence face covers its Hangul), so it stays system-only.
 */
const BUNDLED_FACES: readonly BundledFace[] = [
  { family: 'DW Pagella', url: new URL('./fonts/tex-gyre-pagella-latin-400-normal.woff2', import.meta.url).href },
  { family: 'DW Humanist Sans', url: new URL('./fonts/pt-sans-latin-400-normal.woff2', import.meta.url).href },
  { family: 'DW Uncial Antiqua', url: new URL('./fonts/uncial-antiqua-latin-400-normal.woff2', import.meta.url).href },
  { family: 'DW Cousine', url: new URL('./fonts/cousine-latin-400-normal.woff2', import.meta.url).href },
  { family: 'DW Arimo', url: new URL('./fonts/arimo-latin-400-normal.woff2', import.meta.url).href },
  { family: 'DW Tinos', url: new URL('./fonts/tinos-latin-400-normal.woff2', import.meta.url).href },
];

/** Every bundled @font-face name, for tests and callers that want to wait on one. */
export const BUNDLED_FACE_FAMILIES: readonly string[] = BUNDLED_FACES.map((f) => f.family);

/** CSS font-family value per family: the system face first, then the bundled face, then a generic. */
export const FAMILY_CSS_STACK: Readonly<Record<VectorFamily, string>> = {
  palatino: "'Palatino Linotype', 'DW Pagella', serif",
  tahoma: "Tahoma, 'DW Humanist Sans', sans-serif",
  stonehenge: "Stonehenge, 'DW Uncial Antiqua', serif",
  courier: "'Courier New', 'DW Cousine', monospace",
  arial: "Arial, 'DW Arimo', sans-serif",
  times: "'Times New Roman', 'DW Tinos', serif",
  gulim: "Gulim, 'Malgun Gothic', sans-serif",
};

/** How long loadVectorFaces waits on one face before it resolves without it. */
export const FACE_LOAD_TIMEOUT_MS = 3000;

const STYLE_ID = 'dw-vector-faces';
const loads = new WeakMap<Document, Promise<void>>();

/** The @font-face rules text for every bundled face (regular weight, swap so text never waits on the file). */
function fontFaceCss(): string {
  return BUNDLED_FACES
    .map((f) => `@font-face{font-family:'${f.family}';font-style:normal;font-weight:400;font-display:swap;src:url('${f.url}') format('woff2')}`)
    .join('\n');
}

/**
 * Inject the @font-face rules once per document and wait for each bundled face to load. Idempotent: a second
 * call returns the first call's promise and adds no second style element. Always resolves: a face that fails to
 * load or does not settle within FACE_LOAD_TIMEOUT_MS (offline, blocked, no FontFaceSet) leaves the system face or the generic family to draw the text.
 */
export function loadVectorFaces(doc: Document): Promise<void> {
  const existing = loads.get(doc);
  if (existing) return existing;
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = fontFaceCss();
    (doc.head ?? doc.documentElement).appendChild(style);
  }
  const set = (doc as Document & { fonts?: { load?: (font: string) => Promise<unknown> } }).fonts;
  const p = Promise.all(
    BUNDLED_FACES.map(async (f) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // A load that never settles (a stalled request) must not hang the caller: give up after FACE_LOAD_TIMEOUT_MS.
        await Promise.race([
          set?.load?.(`16px '${f.family}'`),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, FACE_LOAD_TIMEOUT_MS); }),
        ]);
      } catch {
        // resolve anyway: the CSS stack falls back to the system face / generic family
      } finally {
        clearTimeout(timer);
      }
    }),
  ).then(() => undefined);
  loads.set(doc, p);
  return p;
}

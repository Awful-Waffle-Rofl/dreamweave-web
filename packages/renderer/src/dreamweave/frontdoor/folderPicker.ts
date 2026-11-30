/**
 * DreamWeave front door: pick the game folder instead of three files.
 *
 * The three file names come from files/pins.ts (REQUIRED_ROLES + DAT_FILE_NAMES), matched case-insensitively. Only
 * the three matches are ever opened (getFile on a handle, or handed on from the folder input's list): the folder's
 * other entries are listed by name and nothing else. highres is optional and is not looked for here.
 *
 * Chromium: `showDirectoryPicker`, searching the chosen folder and at most MAX_DEPTH levels below it, shallowest
 * match first. Elsewhere: the page's `<input type=file webkitdirectory>` list, filtered by the same names and depth.
 */
import { DAT_FILE_NAMES, REQUIRED_ROLES } from '../files/pins.js';

/** Sub-folder levels searched below the chosen folder. */
export const MAX_DEPTH = 2;

export type FolderPick =
  /** All three found (the File objects are the matches, unread). */
  | { kind: 'files'; files: File[] }
  /** Some of the three are not there: their canonical names. */
  | { kind: 'missing'; missing: string[] }
  | { kind: 'cancelled' }
  /** The browser has no directory picker (the view then opens its folder input). */
  | { kind: 'unsupported' }
  | { kind: 'failed' };

interface FileHandleLike { kind: 'file'; name: string; getFile(): Promise<File> }
interface DirHandleLike { kind: 'directory'; name: string; values(): AsyncIterable<FileHandleLike | DirHandleLike> }

const REQUIRED_NAMES: readonly string[] = REQUIRED_ROLES.map((r) => DAT_FILE_NAMES[r]);
const wanted = (name: string): string | null => REQUIRED_NAMES.find((n) => n.toLowerCase() === name.toLowerCase()) ?? null;

const result = (found: Map<string, File>): FolderPick => {
  const missing = REQUIRED_NAMES.filter((n) => !found.has(n));
  return missing.length ? { kind: 'missing', missing } : { kind: 'files', files: REQUIRED_NAMES.map((n) => found.get(n)!) };
};

/** Chromium's directory picker; `unsupported` when the window has none. */
export async function pickGameFolder(win: unknown = globalThis): Promise<FolderPick> {
  const picker = (win as { showDirectoryPicker?: (o: unknown) => Promise<DirHandleLike> }).showDirectoryPicker;
  if (typeof picker !== 'function') return { kind: 'unsupported' };
  let root: DirHandleLike;
  try {
    root = await picker.call(win, { mode: 'read' });
  } catch (e) {
    return (e as { name?: string })?.name === 'AbortError' ? { kind: 'cancelled' } : { kind: 'failed' };
  }
  try {
    const found = new Map<string, FileHandleLike>();
    // Breadth first: at the same name, the shallowest copy wins.
    let level: DirHandleLike[] = [root];
    for (let depth = 0; level.length && depth <= MAX_DEPTH && found.size < REQUIRED_NAMES.length; depth++) {
      const next: DirHandleLike[] = [];
      for (const dir of level) {
        for await (const entry of dir.values()) {
          if (entry.kind === 'directory') { if (depth < MAX_DEPTH) next.push(entry); continue; }
          const n = wanted(entry.name);
          if (n && !found.has(n)) found.set(n, entry);
        }
      }
      level = next;
    }
    const files = new Map<string, File>();
    for (const [n, handle] of found) files.set(n, await handle.getFile());
    return result(files);
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * The `<input webkitdirectory>` list: File.webkitRelativePath is "Chosen/sub/file.dat". Names are matched
 * case-insensitively, at most MAX_DEPTH folders below the chosen one, the shallowest copy first. An empty list (the
 * player cancelled) is `cancelled`.
 */
export function pickFromFolderList(list: readonly File[]): FolderPick {
  if (!list.length) return { kind: 'cancelled' };
  const best = new Map<string, { file: File; depth: number }>();
  for (const f of list) {
    const n = wanted(f.name);
    if (!n) continue;
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    const depth = rel.split('/').length - 2; // "Chosen/file" is depth 0
    if (depth > MAX_DEPTH) continue;
    const have = best.get(n);
    if (!have || depth < have.depth) best.set(n, { file: f, depth });
  }
  return result(new Map([...best].map(([n, v]) => [n, v.file])));
}

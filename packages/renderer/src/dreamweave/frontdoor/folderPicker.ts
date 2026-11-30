/**
 * DreamWeave front door: pick the game folder instead of three files.
 *
 * The three file names come from files/pins.ts (REQUIRED_ROLES + DAT_FILE_NAMES), matched case-insensitively. Only
 * the three matches are ever opened (getFile on a handle, or handed on from the folder input's list): the folder's
 * other entries are listed by name and nothing else. highres is optional and is not looked for here.
 *
 * Chromium: `showDirectoryPicker`, searching the chosen folder and at most MAX_DEPTH levels below it, shallowest
 * match first, in name order. The scan is bounded (ENTRY_BUDGET entries, DEADLINE_MS) and stops listing a folder
 * once it has all three. A subfolder that cannot be read is skipped. A name found twice at its best depth is an
 * error naming the folders (the old picker refused a repeated file the same way: localImport.ts). Elsewhere: the
 * page's `<input type=file webkitdirectory>` list, with the same names, depth and duplicate rule.
 */
import { DAT_FILE_NAMES, REQUIRED_ROLES } from '../files/pins.js';

/** Sub-folder levels searched below the chosen folder. */
export const MAX_DEPTH = 2;
/** Directory entries looked at in one scan, over all folders. */
export const ENTRY_BUDGET = 20_000;
/** Wall-clock limit of one scan. */
export const DEADLINE_MS = 5_000;

export type FolderPick =
  /** All three found (the File objects are the matches, unread), in role order. */
  | { kind: 'files'; files: File[] }
  /** Some of the three are not there: their canonical names. `truncated`: the scan hit its budget or deadline first. */
  | { kind: 'missing'; missing: string[]; truncated?: boolean }
  /** A name found more than once at its best depth: `folders` are the folders holding the copies. */
  | { kind: 'duplicate'; name: string; folders: string[] }
  /** The folder input reported a folder with no files in it. */
  | { kind: 'empty' }
  | { kind: 'cancelled' }
  /** The browser has no directory picker (the view then opens its folder input). */
  | { kind: 'unsupported' }
  | { kind: 'failed' };

interface FileHandleLike { kind: 'file'; name: string; getFile(): Promise<File> }
interface DirHandleLike { kind: 'directory'; name: string; values(): AsyncIterable<FileHandleLike | DirHandleLike> }

export interface ScanOptions {
  /** Called once the player has chosen a folder and the scan starts (the view then shows "looking"). */
  onScan?: () => void;
  now?: () => number;
  entryBudget?: number;
  deadlineMs?: number;
}

const REQUIRED_NAMES: readonly string[] = REQUIRED_ROLES.map((r) => DAT_FILE_NAMES[r]);
const wanted = (name: string): string | null => REQUIRED_NAMES.find((n) => n.toLowerCase() === name.toLowerCase()) ?? null;
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Candidate<T> { depth: number; folder: string; item: T }

/** Shared verdict: the best depth per name, a duplicate there, or the three in role order. */
function decide<T>(cands: Map<string, Array<Candidate<T>>>, truncated: boolean): { kind: 'ok'; items: Map<string, T> } | Exclude<FolderPick, { kind: 'files' }> {
  const items = new Map<string, T>();
  for (const name of REQUIRED_NAMES) {
    const all = cands.get(name) ?? [];
    if (!all.length) continue;
    const best = Math.min(...all.map((c) => c.depth));
    const here = all.filter((c) => c.depth === best).sort((a, b) => byText(a.folder, b.folder));
    if (here.length > 1) return { kind: 'duplicate', name, folders: here.map((c) => c.folder) };
    items.set(name, here[0].item);
  }
  const missing = REQUIRED_NAMES.filter((n) => !items.has(n));
  if (missing.length) return truncated ? { kind: 'missing', missing, truncated: true } : { kind: 'missing', missing };
  return { kind: 'ok', items };
}

/** Chromium's directory picker; `unsupported` when the window has none. */
export async function pickGameFolder(win: unknown = globalThis, o: ScanOptions = {}): Promise<FolderPick> {
  const picker = (win as { showDirectoryPicker?: (o: unknown) => Promise<DirHandleLike> }).showDirectoryPicker;
  if (typeof picker !== 'function') return { kind: 'unsupported' };
  let root: DirHandleLike;
  try {
    root = await picker.call(win, { mode: 'read' });
  } catch (e) {
    return (e as { name?: string })?.name === 'AbortError' ? { kind: 'cancelled' } : { kind: 'failed' };
  }
  o.onScan?.();
  const now = o.now ?? ((): number => Date.now());
  const started = now();
  const budget = o.entryBudget ?? ENTRY_BUDGET;
  const deadline = o.deadlineMs ?? DEADLINE_MS;
  let seen = 0;
  let truncated = false;
  const cands = new Map<string, Array<Candidate<FileHandleLike>>>();
  const have = (): boolean => REQUIRED_NAMES.every((n) => (cands.get(n)?.length ?? 0) > 0);
  const over = (): boolean => { if (seen >= budget || now() - started > deadline) { truncated = true; return true; } return false; };
  try {
    // Breadth first, folders in name order. Once all three are found, deeper levels are not opened (the level that
    // found the last one is finished first, so a copy beside it is still seen).
    let level: Array<{ dir: DirHandleLike; path: string }> = [{ dir: root, path: root.name }];
    for (let depth = 0; level.length && depth <= MAX_DEPTH && !have() && !truncated; depth++) {
      const next: Array<{ dir: DirHandleLike; path: string }> = [];
      for (const { dir, path } of level) {
        if (over()) break;
        const here = new Set<string>();
        try {
          for await (const entry of dir.values()) {
            seen++;
            if (entry.kind === 'directory') { if (depth < MAX_DEPTH) next.push({ dir: entry, path: `${path}/${entry.name}` }); }
            else {
              const n = wanted(entry.name);
              if (n) { (cands.get(n) ?? cands.set(n, []).get(n)!).push({ depth, folder: path, item: entry }); here.add(n); }
            }
            // This folder has all three: nothing more to learn from it.
            if (here.size === REQUIRED_NAMES.length) break;
            if (over()) break;
          }
        } catch (e) {
          if (depth === 0) throw e; // the chosen folder itself cannot be read
          // An unreadable subfolder is skipped.
        }
      }
      next.sort((a, b) => byText(a.path, b.path));
      level = next;
    }
  } catch { return { kind: 'failed' }; }
  try {
    const d = decide(cands, truncated);
    if (d.kind !== 'ok') return d;
    const files = await Promise.all(REQUIRED_NAMES.map((n) => d.items.get(n)!.getFile()));
    return { kind: 'files', files };
  } catch { return { kind: 'failed' }; }
}

/**
 * The `<input webkitdirectory>` list: File.webkitRelativePath is "Chosen/sub/file.dat". Names are matched
 * case-insensitively, at most MAX_DEPTH folders below the chosen one, the shallowest copy first. An empty list from
 * a change event is a folder with no files (a cancelled dialog fires no change event, so it never gets here).
 */
export function pickFromFolderList(list: readonly File[]): FolderPick {
  if (!list.length) return { kind: 'empty' };
  const cands = new Map<string, Array<Candidate<File>>>();
  for (const f of [...list].sort((a, b) => byText(relOf(a), relOf(b)))) {
    const n = wanted(f.name);
    if (!n) continue;
    const rel = relOf(f);
    const parts = rel.split('/');
    const depth = parts.length - 2; // "Chosen/file" is depth 0
    if (depth > MAX_DEPTH) continue;
    (cands.get(n) ?? cands.set(n, []).get(n)!).push({ depth, folder: parts.slice(0, -1).join('/') || '.', item: f });
  }
  const d = decide(cands, false);
  return d.kind === 'ok' ? { kind: 'files', files: REQUIRED_NAMES.map((n) => d.items.get(n)!) } : d;
}
const relOf = (f: File): string => (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;

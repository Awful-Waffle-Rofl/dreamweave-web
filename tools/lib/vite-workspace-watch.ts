/**
 * The dev server must watch the workspace package sources it serves from outside its root.
 *
 * vite.config.ts roots the dev server at packages/renderer and aliases @ac/acgl2, @ac/shared, @ac/world-geom, @ac/network and @ac/dat-parser to
 * the sibling packages' src directories, which are OUTSIDE that root. Vite watches a file it serves from outside the root by the inode it had when
 * it was first transformed. `git checkout` (and any editor that saves by rename) replaces the file with a new inode, so the watch is lost, the old
 * transform stays cached, and the page runs a MIX: the renderer's files (inside the root, whose directories are watched) at the new commit over the
 * core files (outside it) at the old one. Real case (2026-12-21, grass placement): a preview moved from one commit to a later one under a running
 * server served the later `install.ts` over the earlier `GrassField.ts`, `GrassPass.ts`, `contract.ts` and `land.ts`; the books read a counter the
 * served core never set, and the look was the earlier commit's (tools/probe-vite-stale.sh measures it).
 *
 * Watching the directories themselves means a new file in one is seen whichever way it arrived. The server's chokidar instance does the rest.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** The package source directories the dev server serves through aliases, relative to the repo root (vite.config.ts `resolve.alias`). */
export const WORKSPACE_SOURCE_DIRS: readonly string[] = [
  'packages/shared/src',
  'packages/network/src',
  'packages/dat-parser/src',
  'packages/acgl2/src',
  'packages/world-geom/src',
];

/** The absolute directories to add to the dev server's watcher: every WORKSPACE_SOURCE_DIRS entry that exists under `root`. */
export function workspaceWatchDirs(root: string, exists: (p: string) => boolean = existsSync): string[] {
  return WORKSPACE_SOURCE_DIRS.map((d) => resolve(root, d)).filter((d) => exists(d));
}

/** The slice of Vite's dev server the plugin touches (so a test can fake it). */
export interface WatchableServer { watcher: { add(paths: string | readonly string[]): unknown } }

/** The Vite plugin: at dev-server start, watch the workspace package source directories. Serve only (a build has no watcher). */
export function workspaceSourceWatchPlugin(root: string, exists?: (p: string) => boolean): { name: string; apply: 'serve'; configureServer(server: WatchableServer): void } {
  return {
    name: 'acjs-workspace-source-watch',
    apply: 'serve',
    configureServer(server) { server.watcher.add(workspaceWatchDirs(root, exists)); },
  };
}

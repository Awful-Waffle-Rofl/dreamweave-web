/**
 * World readiness: whether acgl2 can draw what the host fed it without a stall on its first frame.
 *
 * acgl2's loaders work at load time, so a block fed to it is on the CPU at once; what is left for the first frame is the GPU side. Its uploads
 * (mesh arena ranges, texture-array layers, part and surface rows) happen inside a draw's prelude, and a hidden world draws nothing, so under a
 * portal-space cover they would all land on the first uncovered frame. `Acgl2.settleUploads()` runs that prelude without drawing; this record says
 * whether anything is left for it (`uploadDebt`), whether the programs are linked, and whether the loader still owes blocks (`waitingBlocks`).
 *
 * Caveat: the programs are already linked at build, and `waitingBlocks` is 0 for a whole-file dat, so there readiness reduces to `uploadDebt === 0`: it says the GPU
 * holds everything FED so far. With a streamed dat a block still owed a file counts in `waitingBlocks`, so the world is not ready until it has arrived.
 */
export interface WorldReadiness {
  /** The programs finished linking (a link still running makes the first draw wait for it). */
  programsReady: boolean;
  /** Upload work not yet issued: staged arena ranges + texture layers waiting + data-texture rows dirty. 0 = the GPU holds everything fed so far. */
  uploadDebt: number;
  /** Blocks the loader waits on a file for (`WorldLoader.waitingBlocks`: pending terrain files plus blocks rebuilt for a missing model; 0 for a whole-file dat). */
  waitingBlocks: number;
}

/** True when nothing is left that would land on the first frame. */
export function isWorldReady(r: WorldReadiness): boolean {
  return r.programsReady && r.uploadDebt === 0 && r.waitingBlocks === 0;
}

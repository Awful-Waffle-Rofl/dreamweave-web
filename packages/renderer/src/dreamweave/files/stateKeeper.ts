/**
 * The worker-side owner of state.json: loads it, applies changes, and saves
 * them one at a time.
 *
 * Torn-write safety: every save writes a journal copy into the work directory
 * first, then state.json. A tab killed mid-write leaves at least one of the two
 * whole, and load() falls back to the journal, so a crash can never lose the
 * resume record (which would cost a full re-download).
 */
import { DAT_PINS, JOURNAL_FILE_NAME, OPFS_DATS_DIR, OPFS_WORK_DIR, STATE_FILE_NAME } from './pins.js';
import { emptyState, parseDatState, serializeDatState, type DatStateV1, type PinTable } from './state.js';
import type { GameFileStore } from './store.js';
import { AbortedError } from './throttle.js';

export { JOURNAL_FILE_NAME };

export class StateKeeper {
  private chain: Promise<void> = Promise.resolve();
  private retired = false;
  /** Rejecters of saves queued but not started yet (retire() drops them). */
  private readonly queued = new Set<() => void>();

  private constructor(private readonly store: GameFileStore, public state: DatStateV1, private readonly now: () => Date) {}

  static async load(store: GameFileStore, pins: PinTable = DAT_PINS, now: () => Date = () => new Date()): Promise<StateKeeper> {
    for (const [dir, name] of [[OPFS_DATS_DIR, STATE_FILE_NAME], [OPFS_WORK_DIR, JOURNAL_FILE_NAME]] as const) {
      const text = await store.readText(dir, name).catch(() => null);
      if (text === null) continue;
      const parsed = parseDatState(text, pins);
      if (parsed.ok) return new StateKeeper(store, parsed.state, now);
    }
    return new StateKeeper(store, emptyState(now()), now);
  }

  /** Persist the current state (queued behind any save in progress). Rejects with AbortedError once retired. */
  save(): Promise<void> {
    if (this.retired) return Promise.reject(new AbortedError());
    let drop!: () => void;
    const dropped = new Promise<never>((_, reject) => { drop = () => reject(new AbortedError()); });
    const run = async () => {
      this.queued.delete(drop);
      if (this.retired) throw new AbortedError();
      this.state.updatedAt = this.now().toISOString();
      const text = serializeDatState(this.state);
      await this.store.writeText(OPFS_WORK_DIR, JOURNAL_FILE_NAME, text);
      // Retired while the journal write was in flight (it hung and the run moved on): stop before state.json, which a
      // later run may already have written.
      if (this.retired) throw new AbortedError();
      await this.store.writeText(OPFS_DATS_DIR, STATE_FILE_NAME, text);
    };
    this.queued.add(drop);
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return Promise.race([next, dropped]);
  }

  /**
   * The owner is done with this keeper (its run ended, possibly while a save hung and was abandoned): saves still
   * queued never run, later save() calls reject, and a save whose journal write is in flight stops before state.json.
   * Without this, a hung save that let go later (and the saves queued behind it) would write this run's state over a
   * later run's state.json.
   *
   * Residual: a journal or state.json write already handed to the store cannot be recalled. A late journal write
   * replaces the journal with this run's (older) state; state.json, which load() reads first, is untouched, and the
   * next save of the later run rewrites the journal. A late state.json write (retired after the journal write
   * finished) can still land; the store has no generation check to refuse it.
   */
  retire(): void {
    this.retired = true;
    for (const drop of this.queued) drop();
    this.queued.clear();
  }
}

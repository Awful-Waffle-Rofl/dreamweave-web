/**
 * Guides & news: this browser's memory. Every access is guarded: with localStorage blocked or full, what was written is
 * still remembered until the page closes.
 */
const held = new Map<string, string>();

export function readStored(key: string): string | null {
  const own = held.get(key);
  if (own !== undefined) return own;
  try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; }
}

export function writeStored(key: string, value: string): void {
  try {
    globalThis.localStorage.setItem(key, value);
    held.delete(key);
  } catch { held.set(key, value); }
}

/** Tests only: drop what was kept for a storage that refused it. */
export function resetGuideStorage(): void { held.clear(); }

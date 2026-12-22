/** RynthLink: at most `max` inside any `windowMs`. Everything on 127.0.0.1 can talk to the page, so what it asks is counted. */
export function createRateWindow(max: number, windowMs: number, now: () => number): () => boolean {
  /** When each admission inside the current window was made. */
  const at: number[] = [];
  return () => {
    const t = now();
    while (at.length && t - at[0] >= windowMs) at.shift();
    if (at.length >= max) return false;
    at.push(t);
    return true;
  };
}

/** The N nearest of a stream of (guid, squared distance), nearest first; ties keep arrival order. Reused: no allocation per run once warm. */
export class NearestN {
  readonly guids: number[] = [];
  private readonly d2s: number[] = [];
  count = 0;
  private cap = 0;

  reset(cap: number): void {
    this.cap = cap;
    this.count = 0;
  }

  offer(guid: number, d2: number): void {
    const n = this.count, cap = this.cap;
    if (cap <= 0 || (n === cap && d2 >= this.d2s[n - 1])) return;
    let j = n < cap ? n : n - 1;
    while (j > 0 && this.d2s[j - 1] > d2) { this.guids[j] = this.guids[j - 1]; this.d2s[j] = this.d2s[j - 1]; j--; }
    this.guids[j] = guid; this.d2s[j] = d2;
    if (n < cap) this.count = n + 1;
  }
}

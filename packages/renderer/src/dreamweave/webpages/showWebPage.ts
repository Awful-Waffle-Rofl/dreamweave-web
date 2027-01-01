/** DreamWeave fork: opening a website page panel once its sign-in code has (or has not) arrived. */
export type SignIn = { ok: true; code: string } | { ok: false; why: string };

export async function showWebPage<R extends SignIn>(d: {
  request(): Promise<R>;
  /** Open the panel for this answer. */
  open(r: R): void;
  /** The panel is up. */
  opened(): void;
}): Promise<void> {
  const r = await d.request();
  if (!r.ok && r.why === 'busy') return; // a sign-in request is already in flight: the second click does nothing
  d.open(r);
  d.opened(); // after the panel is up, so an offer the window makes never shows first and vanishes under it
}

/**
 * A norender page never draws its world canvas on its own, so a PAGE screenshot (Playwright `page.screenshot`) would show an undrawn
 * canvas. This asks the page's agent API for one frame (its `screenshot()` queues a capture and the next beat draws it, and the compositor
 * keeps that frame until the next draw), then returns. A no-op on a page without `norender` in its URL, and never throws: a failed
 * capture only leaves the screenshot as it would have been.
 */
export async function drawOneFrame(page: { url(): string; evaluate(fn: string): Promise<unknown> }): Promise<boolean> {
  try {
    const v = new URL(page.url()).searchParams.get('norender');
    if (v !== '1' && v !== 'true') return false;
    const got = await page.evaluate('(async () => { const a = window.__acAgent; if (!a || !a.screenshot) return false; try { const s = await a.screenshot(); return !!s; } catch (e) { return false; } })()');
    return got === true;
  } catch { return false; }
}


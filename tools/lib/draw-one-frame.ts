/**
 * A norender page never draws its world canvas on its own, so a PAGE screenshot (Playwright `page.screenshot`) would show an undrawn
 * canvas. This asks the page's agent API for one frame (its `screenshot()` queues a capture and the next beat draws it, and the compositor
 * keeps that frame until the next draw), then returns. A no-op on a page without `norender` in its URL, and never throws: a failed
 * capture only leaves the screenshot as it would have been.
 *
 * Never waits longer than `timeoutMs`: the callers are failure dumps and the daemon's /screenshot, and a wedged page (its evaluate never
 * answers) must not stop them from taking the screenshot they were going to take anyway. The page's own capture gives up sooner when it
 * can (20 s with the world shown, at once with the canvas hidden or a portal tunnel up), so this is the backstop.
 */
export const DRAW_ONE_FRAME_TIMEOUT_MS = 25_000;

export async function drawOneFrame(page: { url(): string; evaluate(fn: string): Promise<unknown> }, timeoutMs: number = DRAW_ONE_FRAME_TIMEOUT_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const v = new URL(page.url()).searchParams.get('norender');
    if (v !== '1' && v !== 'true') return false;
    const ask = page.evaluate('(async () => { const a = window.__acAgent; if (!a || !a.screenshot) return false; try { const s = await a.screenshot(); return !!s; } catch (e) { return false; } })()');
    const lapse = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    // A late rejection of the abandoned evaluate must not become an unhandled rejection.
    ask.catch(() => undefined);
    return (await Promise.race([ask, lapse])) === true;
  } catch { return false; } finally { if (timer !== undefined) clearTimeout(timer); }
}

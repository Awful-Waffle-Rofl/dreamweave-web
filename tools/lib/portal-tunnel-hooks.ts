/**
 * The proof tool's hook inside the tunnel's worker (tools/portal-tunnel-proof.ts). The page's `Worker` constructor is wrapped so the tunnel worker starts as a
 * blob module that installs these first and then imports the real script; no code of the client knows. It can, on a `{ __proof }` message:
 *   lose    lose the worker's WebGL context;
 *   quiet   drop everything the worker posts for `ms` (a worker that stops reporting while it goes on drawing);
 *   freeze / thaw  hold the worker's clock at one page time.
 * And at the end of EVERY tunnel (the page's `end` message, held until two rendered frames of the page have taken the overlay off the screen) it paints the worker's
 * canvas MAGENTA, lets that frame be committed, and only then hands `end` on: the client's own clear is what has to remove it. The control (`noclear`) defeats
 * that clear (magenta instead of transparent, and no shrink to 1x1), so a canvas that is shown again before its new frame has arrived is impossible to miss.
 */

/** The worker side, as plain JavaScript; `__URL__` is the real worker script. */
export const WORKER_HOOKS = `
const queue = [];
let real = null, holding = false, held = null, quietUntil = 0, noclear = false;
const post = self.postMessage.bind(self);
// a quiet worker: frames and reports of them go unsent. 'cleared' is let through, as a real worker's messages are late but never lost.
self.postMessage = (m, t) => { if (Date.now() >= quietUntil || (m && m.t === 'cleared')) post(m, t); };
const proto = WebGL2RenderingContext.prototype;
for (const name of ['clear', 'useProgram', 'drawElements', 'drawArrays', 'drawElementsInstanced']) {
  const f = proto[name];
  proto[name] = function (...a) { self.__gl = this; return f.apply(this, a); };
}
const clear = WebGL2RenderingContext.prototype.clear;
const paint = (gl) => {
  const fb = gl.getParameter(gl.FRAMEBUFFER_BINDING), scissor = gl.isEnabled(gl.SCISSOR_TEST), color = gl.getParameter(gl.COLOR_CLEAR_VALUE), mask = gl.getParameter(gl.COLOR_WRITEMASK);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.disable(gl.SCISSOR_TEST);
  gl.colorMask(true, true, true, true);
  gl.clearColor(1, 0, 1, 1);
  clear.call(gl, gl.COLOR_BUFFER_BIT);
  gl.clearColor(color[0], color[1], color[2], color[3]);
  gl.colorMask(mask[0], mask[1], mask[2], mask[3]);
  if (scissor) gl.enable(gl.SCISSOR_TEST);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
};
const defeatClear = () => {
  if (noclear) return;
  noclear = true;
  const wrapped = proto.clear;
  proto.clear = function (mask) {
    if ((mask & this.COLOR_BUFFER_BIT) && this.getParameter(this.COLOR_CLEAR_VALUE)[3] === 0) { paint(this); return; }
    return wrapped.call(this, mask);
  };
  for (const side of ['width', 'height']) {
    const d = Object.getOwnPropertyDescriptor(OffscreenCanvas.prototype, side);
    Object.defineProperty(OffscreenCanvas.prototype, side, { configurable: true, get: d.get, set(v) { if (v !== 1) d.set.call(this, v); } });
  }
};
const proof = (m) => {
  const gl = self.__gl;
  if (m.__proof === 'lose') { gl && gl.getExtension('WEBGL_lose_context').loseContext(); post({ __proofLost: !!gl }); }
  if (m.__proof === 'quiet') quietUntil = Date.now() + m.ms;
  if (m.__proof === 'freeze') { const at = m.pageMs + m.pageOrigin - performance.timeOrigin; performance.now = () => at; }
  if (m.__proof === 'thaw') delete performance.now;
  if (m.__proof === 'noclear') defeatClear();
};
const pump = () => {
  while (real && !holding && queue.length) {
    const m = queue.shift();
    if (m && m.__proof) { proof(m); continue; }
    if (m && m.t === 'end') { held = m; holding = true; continue; } // until the page has hidden the overlay and says 'paint'
    real.call(self, { data: m });
  }
};
const paintAndGo = () => {
  const gl = self.__gl;
  if (gl && !gl.isContextLost()) { paint(gl); post({ __proofPainted: true }); }
  setTimeout(() => { const m = held; held = null; if (m) real.call(self, { data: m }); holding = false; pump(); }, 100);
};
self.addEventListener('message', (e) => {
  e.stopImmediatePropagation();
  if (e.data && e.data.__proof === 'paint') { paintAndGo(); return; }
  queue.push(e.data);
  pump();
});
import(__URL__).then(() => { real = self.onmessage; pump(); }, (e) => post({ __proofError: String(e) }));
`;

/** The page side, installed before the client's scripts: wraps `Worker` for the tunnel's worker and keeps what the hook reports in `window.__tpw`. */
export const PAGE_WORKER_HOOK = `(() => {
  if (window.top !== window || window.__tpw) return;
  const Real = window.Worker;
  const W = window.__tpw = { worker: null, made: 0, painted: 0, lost: null, errors: [] };
  const shim = ${JSON.stringify(WORKER_HOOKS)};
  window.Worker = function (url, options) {
    if (!options || options.name !== 'dw-portal-tunnel') return new Real(url, options);
    const source = shim.replace('__URL__', JSON.stringify(new URL(String(url), location.href).href));
    const worker = new Real(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })), options);
    W.worker = worker;
    W.made++;
    // A tunnel's end: the worker is told to paint only once the page has rendered the overlay hidden, so the paint itself can never be on screen.
    const send = worker.postMessage.bind(worker);
      if (new URLSearchParams(location.search).has('proofnoclear')) send({ __proof: 'noclear' });
    worker.postMessage = (m, t) => {
      send(m, t);
      if (m && m.t === 'end') requestAnimationFrame(() => requestAnimationFrame(() => send({ __proof: 'paint' })));
    };
    worker.addEventListener('message', (e) => {
      const m = e.data || {};
      if (m.__proofPainted) W.painted++;
      if ('__proofLost' in m) W.lost = m.__proofLost;
      if (m.__proofError) W.errors.push(m.__proofError);
    });
    return worker;
  };
})()`;

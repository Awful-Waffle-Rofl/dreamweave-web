/**
 * The proof tool's hook inside the tunnel's worker (tools/portal-tunnel-proof.ts). The page's `Worker` constructor is wrapped so the tunnel worker starts as a
 * blob module that installs these first and then imports the real script; no code of the client knows. It can, on a `{ __proof }` message:
 *   lose    lose the worker's WebGL context;
 *   quiet   drop everything the worker posts for `ms` (a worker that stops reporting while it goes on drawing);
 *   freeze / thaw  hold the worker's clock at one page time.
 * And at the end of EVERY tunnel (the page's `end` message) it paints the worker's canvas MAGENTA, lets that frame be committed, and only then hands the
 * message on. A canvas that can still be seen later with its old picture is then impossible to miss.
 */

/** The worker side, as plain JavaScript; `__URL__` is the real worker script. */
export const WORKER_HOOKS = `
const queue = [];
let real = null, painting = false, quietUntil = 0;
const post = self.postMessage.bind(self);
self.postMessage = (m, t) => { if (Date.now() >= quietUntil) post(m, t); };
const raf = self.requestAnimationFrame && self.requestAnimationFrame.bind(self);
if (raf) {
  const caf = self.cancelAnimationFrame.bind(self), live = new Map();
  let n = 0;
  self.requestAnimationFrame = (cb) => {
    const id = ++n;
    const run = (t) => { if (painting) { live.set(id, raf(run)); return; } live.delete(id); cb(t); };
    live.set(id, raf(run));
    return id;
  };
  self.cancelAnimationFrame = (id) => { if (live.has(id)) { caf(live.get(id)); live.delete(id); } };
}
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
const proof = (m) => {
  const gl = self.__gl;
  if (m.__proof === 'lose') { gl && gl.getExtension('WEBGL_lose_context').loseContext(); post({ __proofLost: !!gl }); }
  if (m.__proof === 'quiet') quietUntil = Date.now() + m.ms;
  if (m.__proof === 'freeze') { const at = m.pageMs + m.pageOrigin - performance.timeOrigin; performance.now = () => at; }
  if (m.__proof === 'thaw') delete performance.now;
};
const pump = () => {
  while (real && !painting && queue.length) {
    const m = queue.shift();
    if (m && m.__proof) { proof(m); continue; }
    const gl = self.__gl;
    if (m && m.t === 'end' && !m.__painted && gl && !gl.isContextLost()) {
      painting = true;
      paint(gl);
      post({ __proofPainted: true });
      m.__painted = true;
      queue.unshift(m);
      setTimeout(() => { painting = false; pump(); }, 100);
      return;
    }
    real.call(self, { data: m });
  }
};
self.addEventListener('message', (e) => { e.stopImmediatePropagation(); queue.push(e.data); pump(); });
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
    worker.addEventListener('message', (e) => {
      const m = e.data || {};
      if (m.__proofPainted) W.painted++;
      if ('__proofLost' in m) W.lost = m.__proofLost;
      if (m.__proofError) W.errors.push(m.__proofError);
    });
    return worker;
  };
})()`;

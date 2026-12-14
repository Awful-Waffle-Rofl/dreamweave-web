/** Page tasks shared by the live acgl2 tools: read the acgl2 handle, and hook the console so the tool can read back what the page logged. */

/** The acgl2 handle as the page has it: enabled, the instance's books and the last frame's stats. */
export const READ_JS = `(() => {
  const d = window.acDebug, ac = window.__ac;
  return { enabled: ac && ac.acgl2 ? !!ac.acgl2.enabled : null,
    info: d && typeof d.acgl2Info === 'function' ? d.acgl2Info() : null,
    stats: ac && ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null };
})()`;

/** The page's errors, warnings and acgl2 log lines, collected into `window.__acgl2ProbeMsgs` (the PerfPage seam has only evaluate). */
export const CAPTURE_CONSOLE_JS = `(() => {
  const m = window.__acgl2ProbeMsgs = [];
  for (const k of ['error', 'warn']) { const o = console[k].bind(console); console[k] = (...a) => { try { m.push({ type: k, text: a.map(String).join(' ').slice(0, 600) }); } catch (e) {} o(...a); }; }
  const l = console.log.bind(console); console.log = (...a) => { try { const t = a.map(String).join(' '); if (/acgl2/i.test(t)) m.push({ type: 'log', text: t.slice(0, 600) }); } catch (e) {} l(...a); };
  window.addEventListener('error', (e) => m.push({ type: 'pageerror', text: String(e.message).slice(0, 600) }));
  window.addEventListener('unhandledrejection', (e) => m.push({ type: 'rejection', text: String(e.reason).slice(0, 600) }));
})()`;

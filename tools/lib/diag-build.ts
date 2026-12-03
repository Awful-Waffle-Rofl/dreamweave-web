/**
 * DreamWeave fork: the diagnostics build define for vite.config.ts (`__DW_DIAG__`,
 * packages/renderer/src/dreamweave/diagBuild.ts).
 *
 * The dev server and a local production-shaped build (VITE_ACJS_URL_OVERRIDES=1, what the tools/ harnesses drive)
 * keep the debug and diagnostics code; the deployed DreamWeave image's build does not. An upstream (webAC edition or
 * unset) build always keeps it, so upstream's bundle is unchanged. Without it, `console.log` / `console.info` /
 * `console.debug` calls are dropped too (warn and error stay, so a player's console still shows what went wrong).
 */

/** Whether this build keeps its debug and diagnostics code. */
export function diagBuild(command: 'build' | 'serve', edition: 'webac' | 'dreamweave' | null, env: NodeJS.ProcessEnv = process.env): boolean {
  return command === 'serve' || edition !== 'dreamweave' || env.VITE_ACJS_URL_OVERRIDES === '1';
}

/** The console calls a build without diagnostics drops as pure (esbuild `pure`). Never warn or error. */
export const STRIPPED_CONSOLE_CALLS: readonly string[] = ['console.log', 'console.info', 'console.debug'];

/**
 * vite.config.ts's part: the define, and the esbuild options for a build without diagnostics (null for one that keeps
 * them: vite.config.ts then sets no `esbuild` key at all, as before).
 */
export function diagBuildConfig(diag: boolean): { define: { __DW_DIAG__: string }; esbuild: { pure: string[] } | null } {
  return { define: { __DW_DIAG__: JSON.stringify(diag) }, esbuild: diag ? null : { pure: [...STRIPPED_CONSOLE_CALLS] } };
}

/**
 * The page records whether its bundle kept diagnostics (`<meta name="acjs-diag" content="on|off">`), so the release
 * tooling can refuse a DreamWeave release whose bundle kept them (tools/build-web-release.mjs). Only a DreamWeave
 * build is stamped: an upstream page is unchanged. Placed just before `</head>`.
 */
export function diagHtml(html: string, edition: 'webac' | 'dreamweave' | null, diag: boolean): string {
  if (edition !== 'dreamweave') return html;
  // A page the stamp cannot go into would ship unstamped, which the release tooling and the image refuse: say so here.
  if (!html.includes('</head>')) throw new Error('diagHtml: index.html has no </head> for the acjs-diag stamp');
  return html.replace('</head>', `  <meta name="acjs-diag" content="${diag ? 'on' : 'off'}" />\n</head>`);
}

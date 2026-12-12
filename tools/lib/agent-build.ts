/**
 * DreamWeave fork: the agent TEST build define for vite.config.ts (`__DW_AGENT__`,
 * packages/renderer/src/dreamweave/agentBuild.ts), owner ruling 2026-12-11.
 *
 * A DreamWeave bundle exposes no page agent API (`window.__acAgent`). An agent-enabled DreamWeave TEST build exists for
 * automated live playtests on local and sim shards, and is made only with `ACJS_AGENT_TEST_BUILD=1` in the build's
 * environment. The flag is deliberately not VITE_-prefixed: Vite never hands it to client code, so no runtime code can read it.
 * Upstream (webAC edition or unset) builds always have the API, so upstream's bundle is unchanged.
 */

/** Whether the build env asks for the agent test build. */
export function agentTestBuildRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ACJS_AGENT_TEST_BUILD === '1';
}

/**
 * Whether this bundle may expose the page agent API. A DreamWeave PRODUCTION build with the flag set and diagnostics off throws:
 * a test build is always a diagnostics-on build (VITE_ACJS_URL_OVERRIDES=1), which the release tooling and the image already refuse,
 * so the flag can never ride on a deployable build.
 */
export function agentBuild(command: 'build' | 'serve', edition: 'webac' | 'dreamweave' | null, keepDiag: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (edition !== 'dreamweave') return true;
  if (!agentTestBuildRequested(env)) return false;
  if (command === 'build' && !keepDiag) {
    throw new Error('ACJS_AGENT_TEST_BUILD=1 on a DreamWeave production build without diagnostics: an agent test build must also set VITE_ACJS_URL_OVERRIDES=1 (it never deploys)');
  }
  return true;
}

/** vite.config.ts's part: the define. */
export function agentBuildConfig(agent: boolean): { define: { __DW_AGENT__: string } } {
  return { define: { __DW_AGENT__: JSON.stringify(agent) } };
}

/**
 * The page records whether its bundle may expose the agent API (`<meta name="acjs-agent" content="on|off">`), so the built-output
 * guard (tools/check-built-assets.mjs) and the release tooling can refuse a DreamWeave player bundle that carries it. Only a DreamWeave
 * page is stamped (serve and build): an upstream page is unchanged. Placed just before `</head>`.
 */
export function agentHtml(html: string, edition: 'webac' | 'dreamweave' | null, agent: boolean): string {
  if (edition !== 'dreamweave') return html;
  if (!html.includes('</head>')) throw new Error('agentHtml: index.html has no </head> for the acjs-agent stamp');
  return html.replace('</head>', `  <meta name="acjs-agent" content="${agent ? 'on' : 'off'}" />\n</head>`);
}

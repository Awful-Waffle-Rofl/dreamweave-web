import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'path';
import { existsSync, readFileSync } from 'fs';
import { headFromStatPlugin } from './tools/lib/vite-head-from-stat';
import { noReloadClientPlugin, noReloadServerOptions } from './tools/lib/vite-no-reload';
import { diagBuild, diagBuildConfig, diagHtml } from './tools/lib/diag-build';
import { agentBuild, agentBuildConfig, agentHtml } from './tools/lib/agent-build';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { applyEdition, editionAssetMiddleware, editionEmittedFiles } from './tools/lib/edition-html.mjs';

/**
 * The build id the update notifier compares against /version.json
 * (packages/renderer/src/update/UpdateWatcher.ts). ACJS_BUILD_ID (the AWS
 * deploy agent passes the commit) or a BUILD_ID file wins; a local production
 * build gets a timestamp; the dev server is 'dev' (never polls).
 */
function resolveBuildId(command: 'build' | 'serve'): string {
  if (process.env.ACJS_BUILD_ID) return process.env.ACJS_BUILD_ID.trim();
  const file = resolve(__dirname, 'BUILD_ID');
  if (existsSync(file)) {
    const id = readFileSync(file, 'utf8').trim();
    if (id) return id;
  }
  return command === 'build' ? `local-${Date.now()}` : 'dev';
}

/** Emit build-id.txt next to index.html; the web container serves it as /version.json. */
function emitBuildId(buildId: string): Plugin {
  return {
    name: 'acjs-build-id',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'build-id.txt', source: `${buildId}\n` });
    },
  };
}

/**
 * DreamWeave fork: the edition this bundle is built for (VITE_ACJS_EDITION=webac|dreamweave; unset = upstream,
 * unchanged). Baked into the bundle as a define so a missing or unparseable config.json cannot turn a DreamWeave
 * build back into upstream with automation on (dreamweave/edition.ts), and into index.html's identity.
 */
function resolveEdition(): 'webac' | 'dreamweave' | null {
  const v = process.env.VITE_ACJS_EDITION;
  if (v === undefined || v === '') return null;
  if (v === 'webac' || v === 'dreamweave') return v;
  throw new Error(`VITE_ACJS_EDITION must be "webac" or "dreamweave", got ${JSON.stringify(v)}`);
}

/** index.html's page identity for the edition (tools/lib/edition-html.mjs). */
function editionHtml(edition: 'webac' | 'dreamweave' | null): Plugin {
  return { name: 'acjs-edition-html', transformIndexHtml: { order: 'pre', handler: (html: string) => applyEdition(html, edition) } };
}

/** DreamWeave fork: files the edition adds beside index.html (the link-preview image; tools/lib/edition-html.mjs). */
function editionAssets(edition: 'webac' | 'dreamweave' | null): Plugin {
  return {
    name: 'acjs-edition-assets',
    apply: 'build',
    generateBundle() {
      for (const f of editionEmittedFiles(edition, __dirname) as { fileName: string; source: Uint8Array }[]) {
        this.emitFile({ type: 'asset', fileName: f.fileName, source: f.source });
      }
    },
  };
}

/** DreamWeave fork: those files on the dev server too. */
function editionDevAssets(edition: 'webac' | 'dreamweave' | null): Plugin {
  return { name: 'acjs-edition-assets-dev', apply: 'serve', configureServer(server) { server.middlewares.use(editionAssetMiddleware(edition, __dirname)); } };
}

export default defineConfig(({ command }) => {
  const buildId = resolveBuildId(command);
  const edition = resolveEdition();
  // DreamWeave fork: whether this bundle keeps its debug and diagnostics code (tools/lib/diag-build.ts).
  const keepDiag = diagBuild(command, edition);
  const diag = diagBuildConfig(keepDiag);
  // DreamWeave fork: whether this bundle may expose the page agent API (tools/lib/agent-build.ts): only an upstream build, or a DreamWeave
  // test build made with ACJS_AGENT_TEST_BUILD=1 (never deployed).
  const agent = agentBuild(command, edition, keepDiag);
  return {
  define: {
    'import.meta.env.VITE_ACJS_BUILD_ID': JSON.stringify(buildId),
    ...(edition ? { 'import.meta.env.VITE_ACJS_EDITION': JSON.stringify(edition) } : {}),
    ...diag.define,
    ...agentBuildConfig(agent).define,
  },
  ...(diag.esbuild ? { esbuild: diag.esbuild } : {}),
  // headFromStatPlugin: a dev HEAD for a DAT answers from stat instead of
  // reading all 926 MB through sirv (OPS.vite-head-dat-stall).
  // noReloadClientPlugin: under ACJS_VITE_NO_RELOAD=1, /@vite/client is an inert stand-in with no socket
  // (tools/lib/vite-no-reload.ts), so a no-reload page logs no failed-WebSocket errors.
  plugins: [emitBuildId(buildId), editionHtml(edition), editionAssets(edition), editionDevAssets(edition), headFromStatPlugin(), noReloadClientPlugin() as Plugin | null,
    // DreamWeave fork: index.html says whether this bundle kept diagnostics (tools/lib/diag-build.ts diagHtml).
    { name: 'acjs-diag-html', apply: 'build', transformIndexHtml: (html: string) => diagHtml(html, edition, keepDiag) } as Plugin,
    // DreamWeave fork: index.html says whether this bundle may expose the agent API (tools/lib/agent-build.ts agentHtml), serve and build.
    { name: 'acjs-agent-html', transformIndexHtml: (html: string) => agentHtml(html, edition, agent) } as Plugin],
  root: resolve(__dirname, 'packages/renderer'),
  // Dev serves the DATs (and the weenie side-files) straight out of dat/.
  // A production build must NOT copy them into the bundle (1.4 GB of DATs +
  // world.sqlite): they are hosted separately and reached through the runtime
  // config's assetBase (docs/release-plan.md, docs/dat-streaming.md).
  publicDir: command === 'serve' ? resolve(__dirname, 'dat') : false,
  server: {
    port: 3000,
    // ACJS_VITE_NO_RELOAD=1 (agent daemon, GPU worker, screen regression): no HMR and no Vite WebSocket,
    // whose close (e.g. the Mac's lid closing) would reload the page (tools/lib/vite-no-reload.ts).
    ...noReloadServerOptions(),
  },
  build: {
    outDir: resolve(__dirname, 'dist/web'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: true,
  },
  resolve: {
    alias: {
      '@ac/shared': resolve(__dirname, 'packages/shared/src'),
      // Without this alias Vite resolves @ac/network through the workspace
      // symlink and pre-bundles it as a dependency: edits under
      // packages/network/src never reach the running dev server (a stale
      // parser served the CORE.17.o.a after-capture until a --force restart).
      '@ac/network': resolve(__dirname, 'packages/network/src'),
      '@ac/dat-parser': resolve(__dirname, 'packages/dat-parser/src'),
      '@ac/acgl2': resolve(__dirname, 'packages/acgl2/src'),
      '@ac/world-geom': resolve(__dirname, 'packages/world-geom/src'),
      '@ac/renderer': resolve(__dirname, 'packages/renderer/src'),
    },
  },
};
});

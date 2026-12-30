/**
 * The files a static web release carries besides the build: config.json, version.json, and the
 * Cloudflare Workers Static Assets _headers and _redirects that reproduce what the web container's
 * Caddy served (deploy/web/Caddyfile, deploy/web/entrypoint.sh). Pure functions, so the release
 * is tested here rather than discovered live. tools/deploy-web-cf.sh writes them; the plan and the
 * URL contract are in docs/web-hosting-cloudflare-plan.md.
 */

/** Only a flat {"era-id":"http(s)://…"} map passes, as entrypoint.sh's ERA_PAIR check. */
const ERA_ID = /^[a-z0-9][a-z0-9-]*$/;
const ERA_URL = /^https?:\/\/[^"\\\s]+$/;
export function validEraMap(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  const entries = Object.entries(map);
  if (!entries.every(([k, v]) => ERA_ID.test(k) && typeof v === 'string' && ERA_URL.test(v))) return {};
  return Object.fromEntries(entries);
}

/**
 * DreamWeave fork: the hosts the DreamWeave edition's connect-src allows besides 'self' and its own relay:
 * mega's anonymous API and its storage nodes (the player's own game-file download), and archive.org, the fallback
 * copy of the same zip (its /cors/ endpoint answers with CORS headers and does not redirect). ws://127.0.0.1:9191 is
 * the player's own PC, not a host: the RynthLink bridge to the player's own Rynth program, dialled only with the
 * "Connect Rynth" setting on (dreamweave/rynthlink/webSocketTransport.ts RYNTH_BRIDGE_URL). Nothing else, ever.
 */
export const DREAMWEAVE_CONNECT_EXTRA = ['https://g.api.mega.co.nz', 'https://*.userstorage.mega.co.nz', 'https://archive.org', 'ws://127.0.0.1:9191'];

/**
 * DreamWeave fork: the DreamWeave edition's connect-src, as a list. Exactly 'self', the relay's wss
 * origin, the mega hosts, archive.org and the RynthLink address on the player's own PC: no `wss:` wildcard (no Custom... bridge), no bridge https origin (the relay's
 * site is 'self'), and no asset / DAT-set / era host (the edition has none).
 */
export function dreamweaveConnect(config) {
  return [...new Set(["'self'", originOf(config.bridgeUrl), ...DREAMWEAVE_CONNECT_EXTRA, originOf(config.chargenCatalogUrl)].filter(Boolean))];
}

/** DreamWeave fork: the character creator's catalog URL, an https URL or a same-origin path; anything else is refused. */
// The SAME two patterns as RuntimeConfig.ts (CHARGEN_CATALOG_HTTPS / _PATH) and entrypoint.sh's grep.
export const CHARGEN_CATALOG_HTTPS = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[^"\\\s;]*)?$/;
export const CHARGEN_CATALOG_PATH = /^\/(?!\/)[^"\\\s;]*$/;
function chargenCatalogUrl(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !(CHARGEN_CATALOG_HTTPS.test(v) || CHARGEN_CATALOG_PATH.test(v))) throw new Error(`env file: chargenCatalogUrl must be an https:// URL or a /path, got ${JSON.stringify(v)}`);
  return v;
}

/** DreamWeave fork: the front door preview's set location, a same-origin path ending /chargen/v1/ (same pattern as RuntimeConfig.ts CHARGEN_SET_PATH and entrypoint.sh). */
export const CHARGEN_SET_PATH = /^\/(?!\/)[^"\\\s;]*chargen\/v1\/$/;
function chargenSetUrl(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !CHARGEN_SET_PATH.test(v)) throw new Error(`env file: chargenSetUrl must be a /path ending chargen/v1/, got ${JSON.stringify(v)}`);
  return v;
}

/** DreamWeave fork: the world map set's location, a same-origin path ending /worldmap/v1/ (same pattern as RuntimeConfig.ts WORLD_MAP_PATH and entrypoint.sh). */
export const WORLD_MAP_PATH = /^\/(?!\/)[^"\\\s;]*worldmap\/v1\/$/;
function worldMapUrl(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !WORLD_MAP_PATH.test(v)) throw new Error(`env file: worldMapUrl must be a /path ending worldmap/v1/, got ${JSON.stringify(v)}`);
  return v;
}

/**
 * DreamWeave fork: the DreamWeave edition's robots.txt, as entrypoint.sh writes it. Open only for an env file saying
 * `"searchIndexing": true` (prod); anything else is hidden.
 */
export function dreamweaveRobots(env) {
  return env.searchIndexing === true
    ? 'User-agent: *\nAllow: /\n\nSitemap: https://www.acdreamweave.com/sitemap.xml\n'
    : 'User-agent: *\nDisallow: /\n';
}

/** config.json, key for key as entrypoint.sh writes it. */
export function buildConfig(env) {
  if (env.edition !== undefined && env.edition !== 'webac' && env.edition !== 'dreamweave') throw new Error(`env file: edition must be "webac" or "dreamweave", got ${JSON.stringify(env.edition)}`);
  // DreamWeave fork: the DreamWeave edition has no game-data host and no automation, whatever the env file says
  // (owner ruling: automation is always off there; a later release turns it on with a code change).
  if (env.edition === 'dreamweave') {
    return {
      assetBase: '',
      bridgeUrl: env.bridgeUrl ?? 'ws://localhost:9090',
      datSet: null,
      sourceUrl: env.sourceUrl || null,
      siteLinks: false, // webAC's own site pages (/about/, /servers/) are not part of the DreamWeave edition
      eraAssetBases: {},
      eraDatSets: {},
      edition: 'dreamweave',
      features: { automation: false },
      chargenCatalogUrl: chargenCatalogUrl(env.chargenCatalogUrl),
      // The front door is opt-in: the key exists only when the env file says `"frontDoor": true`.
      ...(env.frontDoor === true ? { frontDoor: true } : {}),
      ...(chargenSetUrl(env.chargenSetUrl) ? { chargenSetUrl: chargenSetUrl(env.chargenSetUrl) } : {}),
      ...(worldMapUrl(env.worldMapUrl) ? { worldMapUrl: worldMapUrl(env.worldMapUrl) } : {}),
      // The FPS meter starts shown only where the env file says `"showFramerate": true` (none of the committed ones does).
      ...(env.showFramerate === true ? { showFramerate: true } : {}),
      // The indoor sun-shadow skip is on by default: the kill switch key exists only when the env file says `"shadowIndoorSkip": false` (RuntimeConfig.ts shadowIndoorSkip).
      ...(env.shadowIndoorSkip === false ? { shadowIndoorSkip: false } : {}),
      // The worker-drawn portal tunnel's kill switch, only from an env file saying `"portalWorker": false` (RuntimeConfig.ts portalWorker).
      ...(env.portalWorker === false ? { portalWorker: false } : {}),
      // The front door's early shader programs, likewise (RuntimeConfig.ts earlyPrograms).
      ...(env.earlyPrograms === false ? { earlyPrograms: false } : {}),
      // World telemetry (the light first_minute event) is on only where the env file says `"telemetry": true` (RuntimeConfig.ts telemetry).
      ...(env.telemetry === true ? { telemetry: true } : {}),
    };
  }
  return {
    assetBase: env.assetBase ?? '',
    bridgeUrl: env.bridgeUrl ?? 'ws://localhost:9090',
    datSet: env.datSetUrl ? { manifestUrl: env.datSetUrl } : null,
    sourceUrl: env.sourceUrl || null,
    siteLinks: true,
    eraAssetBases: validEraMap(env.eraAssetBases),
    eraDatSets: validEraMap(env.eraDatSets),
  };
}

export function buildVersion(buildId, urgent = false) {
  return { build: buildId || 'dev', urgent: urgent === true };
}

/** scheme://host[:port] of a URL, or '' (entrypoint.sh origin_of). */
export function originOf(url) {
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)/.exec(url ?? '');
  return m ? m[1] : '';
}

/** The CSP entrypoint.sh derives from the config, with its repeated origins listed once. */
export function buildCsp(config) {
  const bridge = originOf(config.bridgeUrl);
  const bridgeHttp = bridge.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://');
  const eraOrigins = [...new Set([...Object.values(config.eraAssetBases), ...Object.values(config.eraDatSets)].map(originOf).filter(Boolean))].sort();
  // DreamWeave: the market page frames (Abilities, Market) load from the catalog's origin; none when it is unset or same-origin.
  if (config.edition === 'dreamweave') return cspWith(dreamweaveConnect(config), originOf(config.chargenCatalogUrl));
  const connect = [...new Set(["'self'", 'wss:', bridge, bridgeHttp, originOf(config.assetBase), originOf(config.datSet?.manifestUrl), ...eraOrigins].filter(Boolean))];
  return cspWith(connect);
}

function cspWith(connect, frameSrc = '') {
  return `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; worker-src 'self' blob:; connect-src ${connect.join(' ')}; ${frameSrc ? `frame-src ${frameSrc}; ` : ''}object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
}

/** Directory pages (each served from <dir>/index.html), e.g. ['about', 'servers']. */
export function htmlPaths(pageDirs) {
  return ['/', '/index.html', ...pageDirs.flatMap((d) => [`/${d}/`, `/${d}/index.html`])];
}

/**
 * _headers: Caddy's security headers on every response, its cache rules per path. HSTS and
 * nosniff come from the zone (Cloudflare's HSTS setting adds both), so they're not repeated.
 */
export function buildHeadersFile(csp, pageDirs, textFiles = ['robots.txt', 'llms.txt', 'llms-full.txt'], { noindex = false } = {}) {
  const block = (path, headers) => `${path}\n${Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n`;
  return [
    block('/*', {
      'Content-Security-Policy': csp,
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
      ...(noindex ? { 'X-Robots-Tag': 'noindex' } : {}), // DreamWeave fork: a host that search engines must not index
    }),
    block('/assets/*', { 'Cache-Control': 'public, max-age=31536000, immutable' }),
    block('/s/*', { 'Cache-Control': 'public, max-age=31536000, immutable' }),
    block('/config.json', { 'Cache-Control': 'no-store' }),
    block('/version.json', { 'Cache-Control': 'no-store' }),
    // Caddy named the charset; Workers' inferred types don't, and a text file read without it
    // may show its curly quotes and middle dots as mojibake. (Module scripts are UTF-8 by spec.)
    ...htmlPaths(pageDirs).map((p) => block(p, { 'Cache-Control': 'no-cache', 'Content-Type': 'text/html; charset=utf-8' })),
    ...textFiles.map((f) => block(`/${f}`, { 'Content-Type': 'text/plain; charset=utf-8' })),
    block('/sitemap.xml', { 'Content-Type': 'text/xml; charset=utf-8' }),
  ].join('');
}

/**
 * _redirects: a directory page without its slash answers 308 to the slash (as Caddy's
 * file_server does), and the slash form is served from its index.html (html_handling is "none",
 * so /index.html and /about/index.html stay 200 instead of redirecting).
 */
export function buildRedirectsFile(pageDirs) {
  return [
    '/ /index.html 200',
    ...pageDirs.flatMap((d) => [`/${d} /${d}/ 308`, `/${d}/ /${d}/index.html 200`]),
  ].join('\n') + '\n';
}

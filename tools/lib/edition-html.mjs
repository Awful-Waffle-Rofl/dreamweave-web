/**
 * DreamWeave fork: the page identity of index.html per edition (used by vite.config.ts's transformIndexHtml
 * and tested on the real packages/renderer/index.html).
 *
 * Upstream's index.html names webAC, playwebac.com and its repository (canonical, Open Graph, JSON-LD,
 * the noscript page). The DreamWeave edition keeps none of that: a title, a description and the noscript
 * line, copy supplied by the owner, and its own link preview: Open Graph / Twitter tags that name DreamWeave and point at
 * og-image.jpg (deploy/web/dreamweave/og-image.jpg, emitted into the bundle by vite.config.ts through
 * editionEmittedFiles). The page also records its edition
 * (`<meta name="acjs-edition">`) so the release tooling can refuse a build made for the other edition.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const DREAMWEAVE_TITLE = 'DreamWeave';
export const DREAMWEAVE_DESCRIPTION = 'Play DreamWeave, an Asheron\'s Call server, in your web browser.';
export const DREAMWEAVE_NOSCRIPT = 'DreamWeave needs JavaScript. On your first visit it can download the original game files (about 500 MB) with your permission, or use your own copy.';
export const DREAMWEAVE_URL = 'https://play.acdreamweave.com/';
export const DREAMWEAVE_OG_IMAGE_FILE = 'og-image.jpg';
/** Absolute: crawlers do not resolve a relative og:image. */
export const DREAMWEAVE_OG_IMAGE_URL = `${DREAMWEAVE_URL}${DREAMWEAVE_OG_IMAGE_FILE}`;
export const DREAMWEAVE_OG_IMAGE_WIDTH = 1200;
export const DREAMWEAVE_OG_IMAGE_HEIGHT = 630;
export const DREAMWEAVE_OG_IMAGE_ALT = 'A DreamWeave character casting a spell at a monster in a torch-lit dungeon';

const NOSCRIPT_MAIN_STYLE = 'max-width: 40em; margin: 3em auto; padding: 0 1em; color: #ddd; font: 16px/1.5 sans-serif;';

/** `edition`: 'dreamweave', 'webac' (upstream's page plus the edition marker) or null (no edition set: the page unchanged). */
export function applyEdition(html, edition) {
  const marker = (e) => `<meta name="acjs-edition" content="${e}" />`;
  if (edition === 'webac') return html.replace('</title>', `</title>\n  ${marker('webac')}`);
  if (edition !== 'dreamweave') return html;
  let out = html;
  const drop = (re) => { out = out.replace(re, ''); };
  out = out.replace(/<title>[\s\S]*?<\/title>/, `<title>${DREAMWEAVE_TITLE}</title>\n  ${marker('dreamweave')}`);
  out = out.replace(/<meta name="description"[^>]*>/, `<meta name="description" content="${DREAMWEAVE_DESCRIPTION}" />`);
  drop(/[ \t]*<link rel="canonical"[^>]*>\n?/g);
  drop(/[ \t]*<meta property="og:[^>]*>\n?/g);
  drop(/[ \t]*<meta name="twitter:[^>]*>\n?/g);
  drop(/[ \t]*<!-- Link previews[\s\S]*?-->\n?/);
  drop(/[ \t]*<!-- What the site is[\s\S]*?-->\n?/);
  drop(/[ \t]*<script type="application\/ld\+json">[\s\S]*?<\/script>\n?/g);
  // The DreamWeave link preview, injected after the drops above so no upstream value can be left behind.
  const preview = [
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', DREAMWEAVE_TITLE],
    ['property', 'og:url', DREAMWEAVE_URL],
    ['property', 'og:title', DREAMWEAVE_TITLE],
    ['property', 'og:description', DREAMWEAVE_DESCRIPTION],
    ['property', 'og:image', DREAMWEAVE_OG_IMAGE_URL],
    ['property', 'og:image:width', String(DREAMWEAVE_OG_IMAGE_WIDTH)],
    ['property', 'og:image:height', String(DREAMWEAVE_OG_IMAGE_HEIGHT)],
    ['property', 'og:image:alt', DREAMWEAVE_OG_IMAGE_ALT],
    ['name', 'twitter:card', 'summary_large_image'],
  ].map(([attr, key, value]) => `  <meta ${attr}="${key}" content="${value}" />`).join('\n');
  out = out.replace(/(<meta name="description"[^>]*>)/, `$1\n${preview}`);
  out = out.replace(/<noscript>[\s\S]*?<\/noscript>/,
    `<noscript>\n    <main style="${NOSCRIPT_MAIN_STYLE}">\n      <p>${DREAMWEAVE_NOSCRIPT}</p>\n    </main>\n  </noscript>`);
  return out;
}

/**
 * Files the edition adds to the bundle besides index.html: the DreamWeave edition's link-preview image; none for
 * webac or an unset edition. `repoRoot` is the checkout (or the Docker build stage's /app).
 */
export function editionEmittedFiles(edition, repoRoot) {
  if (edition !== 'dreamweave') return [];
  return [{ fileName: DREAMWEAVE_OG_IMAGE_FILE, source: readFileSync(join(repoRoot, 'deploy/web/dreamweave', DREAMWEAVE_OG_IMAGE_FILE)) }];
}

/**
 * DreamWeave fork: the page identity of index.html per edition (used by vite.config.ts's transformIndexHtml
 * and tested on the real packages/renderer/index.html).
 *
 * Upstream's index.html names webAC, playwebac.com and its repository (canonical, Open Graph, JSON-LD,
 * the noscript page). The DreamWeave edition keeps none of that: a title, a description, its canonical address,
 * JSON-LD and the noscript page, copy supplied by the owner, and its own link preview: Open Graph / Twitter tags that name DreamWeave and point at
 * og-image.jpg (deploy/web/dreamweave/og-image.jpg, emitted into the bundle by vite.config.ts through
 * editionEmittedFiles). The page also records its edition
 * (`<meta name="acjs-edition">`) so the release tooling can refuse a build made for the other edition.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The plain product name; DREAMWEAVE_TITLE is the page's search and link-preview title. */
export const DREAMWEAVE_NAME = 'DreamWeave';
export const DREAMWEAVE_TITLE = 'DreamWeave - Play Asheron\'s Call in Your Browser';
export const DREAMWEAVE_DESCRIPTION = 'Play Asheron\'s Call in your web browser on DreamWeave, a free community server. Nothing to install: open the page, make a character and start playing.';
/** The page crawlers read without JavaScript (the inside of the <noscript> main element). */
export const DREAMWEAVE_NOSCRIPT = [
  '<h1>Play Asheron\'s Call in your browser</h1>',
  '<p>DreamWeave is a free, volunteer-run Asheron\'s Call server. The official servers closed on January 31, 2017. Here you can play in your web browser, with nothing to install.</p>',
  '<p>This page needs JavaScript and a current version of Chrome, Edge, Firefox or Safari on a desktop or laptop. Your first visit downloads about 500 MB.</p>',
  '<p><a style="color: #9cf;" href="https://www.acdreamweave.com/guides/play-asherons-call">How to play</a> | <a style="color: #9cf;" href="https://www.acdreamweave.com/guides/whats-new">What is new on DreamWeave</a> | <a style="color: #9cf;" href="https://wiki.acdreamweave.com/index.php/Main_Page">Wiki</a></p>',
  '<p>DreamWeave is a fan-run server. It is not affiliated with or endorsed by Warner Bros. Games or any owner of the Asheron\'s Call name.</p>',
];
export const DREAMWEAVE_URL = 'https://play.acdreamweave.com/';
export const DREAMWEAVE_OG_IMAGE_FILE = 'og-image.jpg';
/** Absolute: crawlers do not resolve a relative og:image. */
export const DREAMWEAVE_OG_IMAGE_URL = `${DREAMWEAVE_URL}${DREAMWEAVE_OG_IMAGE_FILE}`;
export const DREAMWEAVE_OG_IMAGE_WIDTH = 1200;
export const DREAMWEAVE_OG_IMAGE_HEIGHT = 630;
export const DREAMWEAVE_OG_IMAGE_ALT = 'A DreamWeave character casting a spell at a monster in a torch-lit dungeon';

/** A value for a double-quoted attribute. */
const attrValue = (v) => v.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** schema.org data for search engines and AI answer tools. A data block: the CSP's script-src does not govern it. */
function jsonLd() {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'VideoGame',
    name: DREAMWEAVE_NAME,
    alternateName: 'DreamWeave Asheron\'s Call server',
    url: DREAMWEAVE_URL,
    description: DREAMWEAVE_DESCRIPTION,
    image: DREAMWEAVE_OG_IMAGE_URL,
    genre: 'MMORPG',
    gamePlatform: 'Web browser',
    applicationCategory: 'Game',
    operatingSystem: 'Windows, macOS, Linux',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  };
  // `<` escaped so no value can end the script element.
  return `  <script type="application/ld+json">\n${JSON.stringify(data, null, 2).replaceAll('<', '\\u003c')}\n  </script>`;
}

const NOSCRIPT_MAIN_STYLE = 'max-width: 40em; margin: 3em auto; padding: 0 1em; color: #ddd; font: 16px/1.5 sans-serif;';

/** `edition`: 'dreamweave', 'webac' (upstream's page plus the edition marker) or null (no edition set: the page unchanged). */
export function applyEdition(html, edition) {
  const marker = (e) => `<meta name="acjs-edition" content="${e}" />`;
  if (edition === 'webac') return html.replace('</title>', `</title>\n  ${marker('webac')}`);
  if (edition !== 'dreamweave') return html;
  let out = html;
  const drop = (re) => { out = out.replace(re, ''); };
  out = out.replace(/<title>[\s\S]*?<\/title>/, `<title>${DREAMWEAVE_TITLE}</title>\n  ${marker('dreamweave')}`);
  out = out.replace(/<meta name="description"[^>]*>/, `<meta name="description" content="${attrValue(DREAMWEAVE_DESCRIPTION)}" />`);
  drop(/[ \t]*<link rel="canonical"[^>]*>\n?/g);
  drop(/[ \t]*<meta property="og:[^>]*>\n?/g);
  drop(/[ \t]*<meta name="twitter:[^>]*>\n?/g);
  drop(/[ \t]*<!-- Link previews[\s\S]*?-->\n?/);
  drop(/[ \t]*<!-- What the site is[\s\S]*?-->\n?/);
  drop(/[ \t]*<script type="application\/ld\+json">[\s\S]*?<\/script>\n?/g);
  // The DreamWeave link preview, injected after the drops above so no upstream value can be left behind.
  const preview = [
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', DREAMWEAVE_NAME],
    ['property', 'og:url', DREAMWEAVE_URL],
    ['property', 'og:title', DREAMWEAVE_TITLE],
    ['property', 'og:description', DREAMWEAVE_DESCRIPTION],
    ['property', 'og:image', DREAMWEAVE_OG_IMAGE_URL],
    ['property', 'og:image:width', String(DREAMWEAVE_OG_IMAGE_WIDTH)],
    ['property', 'og:image:height', String(DREAMWEAVE_OG_IMAGE_HEIGHT)],
    ['property', 'og:image:alt', DREAMWEAVE_OG_IMAGE_ALT],
    ['name', 'twitter:card', 'summary_large_image'],
  ].map(([attr, key, value]) => `  <meta ${attr}="${key}" content="${attrValue(value)}" />`).join('\n');
  const canonical = `  <link rel="canonical" href="${DREAMWEAVE_URL}" />`;
  out = out.replace(/(<meta name="description"[^>]*>)/, (tag) => `${tag}\n${canonical}\n${preview}\n${jsonLd()}`);
  out = out.replace(/<noscript>[\s\S]*?<\/noscript>/,
    `<noscript>\n    <main style="${NOSCRIPT_MAIN_STYLE}">\n      ${DREAMWEAVE_NOSCRIPT.join('\n      ')}\n    </main>\n  </noscript>`);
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

// HTML customization shared by the dev mock (vite.config.js) and the static
// demo (tools/demo/build.mjs).
//
// Kept out of app.js so the demo build doesn't need Express: it only needs the
// board switcher markup and the recolored favicon.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

// Mock favicon: the same mp2040.svg as the real board but in a dev color
// (Nord 15) so a mock/dev browser tab is clearly distinguishable from the
// firmware's red (Nord 11) icon. Inlined as a data URI so no extra request /
// file is needed, and the shared index.html (and firmware) keeps the original
// color.
const MOCK_FAVICON_COLOR = '#B48EAD';
const mockFaviconSvg = readFileSync(
  path.join(rootDir, 'www', 'icons', 'mp2040.svg'), 'utf8'
).replaceAll('#bf616a', MOCK_FAVICON_COLOR);
export const mockFaviconHref = `data:image/svg+xml;base64,${Buffer.from(mockFaviconSvg).toString('base64')}`;

// Injects the board switcher section into the Settings page and swaps the
// favicon. The switcher element ids are what app.js wires up, so keep them.
export function transformDevHtml(html, {
  label = 'Development',
  tooltip = 'Switch which board config the mock API serves. Only available in dev mode.',
  faviconHref = mockFaviconHref,
  icon = 'code',
} = {}) {
  const section = `
      <section id="mock-board-section">
        <h2><span class="heading-icon icon icon-${icon}" aria-hidden="true"></span>${label}</h2>
        <div class="general-form">
          <label for="mock-board">Board</label>
          <span class="icon icon-info field-info" data-tooltip='${tooltip}'></span>
          <select id="mock-board"></select>
        </div>
      </section>
`;
  return html
    .replace(
      '<div id="page-settings" class="page" hidden>',
      '<div id="page-settings" class="page" hidden>\n' + section
    )
    .replace(
      '<link rel="icon" type="image/svg+xml" href="/icons/mp2040.svg">',
      `<link rel="icon" type="image/svg+xml" href="${faviconHref}">`
    );
}

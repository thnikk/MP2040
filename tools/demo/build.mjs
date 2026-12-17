// Static demo build: turns www/ into a GitHub Pages site that runs the real
// configurator against prebuilt per-board JSON instead of a firmware device.
//
//   cd www && npm run build:demo        (or: node tools/demo/build.mjs)
//
// Output: build/demo/ — copied web assets, boards/<id>/{options.json,board.svg},
// the demo shim (tools/demo/demo.js + demo.css) and a CNAME. Nothing here is
// embedded into the firmware: makefsdata.py only reads www/, and every demo
// file lives in tools/demo/ or the generated build/ tree.
//
// The option trees come from the same modules the dev mock uses
// (www/server/boardOptions.js), so the demo seed can't drift from `npm run dev`.

import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findBoardConfigDir, listBoardConfigs, parseBoardConfig } from '../../www/server/parseBoardConfig.js';
import { buildOptions } from '../../www/server/boardOptions.js';
import { transformDevHtml } from '../../www/server/mockHtml.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const wwwDir = path.join(rootDir, 'www');
const outDir = path.join(rootDir, 'build', 'demo');
// Same exclusions as tools/makefsdata.py, plus the dev-only mock server.
const SKIP_DIRS = new Set(['node_modules', 'server']);
const SKIP_FILES = new Set([
  'package.json', 'package-lock.json', 'vite.config.js', 'vite.config.ts',
  '.env', '.env.local',
]);

// Board shown before the visitor picks one (alphabetical ids would otherwise
// start the demo on 2k).
const DEFAULT_BOARD = process.env.MP2040_DEMO_BOARD || 'MacroPad';

// Absolute origin for the tags social scrapers read. They ignore relative
// URLs and a preview can be cached for a long time, so this defaults to the
// production host (matching CNAME) and can be overridden for a preview deploy.
const SITE_URL = (process.env.MP2040_DEMO_URL || 'https://demo.thnikk.moe').replace(/\/+$/, '');
const DEMO_TITLE = 'MP2040 Config Demo';
const DEMO_DESCRIPTION = 'Try the MP2040 keypad configurator in your browser: remap keys, build macros, set up LEDs. No device needed.';
// Committed alongside this script; rendered from og.html (see the comment
// there). Scrapers expect a raster card, and these are its exact dimensions.
const OG_IMAGE = {
  path: '/demo/og.png',
  width: 1200,
  height: 630,
  alt: 'MP2040 web configurator beside a Springboard keypad',
};

// Demo favicon: the firmware icon in Nord 15, matching the dev mock's purple
// tab so a demo is never mistaken for a real board page.
const DEMO_FAVICON_COLOR = '#b48ead';

// --- version ----------------------------------------------------------------
// Mirrors the firmware's version derivation (see the MP2040_VERSION handling in
// CMakeLists.txt); keep the two in sync if the tag format ever changes.
function gitVersion() {
  if (process.env.MP2040_VERSION) return process.env.MP2040_VERSION;
  try {
    const described = execFileSync('git', ['describe', '--tags', '--always', '--abbrev=7'], {
      cwd: rootDir, encoding: 'utf8',
    }).trim();
    const version = described.replace(/-(\d+)-g[0-9a-f]+$/, '+$1');
    return /^v/.test(version) ? version : 'dev';
  } catch {
    return 'dev';
  }
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: rootDir, encoding: 'utf8',
    }).trim();
  } catch {
    return '';
  }
}

// --- steps ------------------------------------------------------------------
function copyWeb() {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(wwwDir, outDir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(wwwDir, src);
      if (!rel) return true;
      const parts = rel.split(path.sep);
      const name = parts[parts.length - 1];
      if (parts.some((part) => SKIP_DIRS.has(part))) return false;
      if (parts.length === 1 && name.startsWith('.')) return false;
      return !SKIP_FILES.has(name);
    },
  });
}

function writeBoards() {
  const configs = listBoardConfigs(rootDir);
  if (configs.length === 0) throw new Error('No board configs found under configs/');
  const boards = [];
  for (const board of configs) {
    const { id } = board;
    const configDir = findBoardConfigDir(id, rootDir);
    if (!configDir) throw new Error(`Cannot resolve config directory for board '${id}'`);
    const parsed = parseBoardConfig(configDir, rootDir);
    const boardDir = path.join(outDir, 'boards', id);
    mkdirSync(boardDir, { recursive: true });
    writeFileSync(path.join(boardDir, 'options.json'), JSON.stringify(buildOptions(parsed)));
    if (parsed.svgPath) copyFileSync(parsed.svgPath, path.join(boardDir, 'board.svg'));

    // Theme-specific product render committed next to the board's config (see
    // tools/svg-render/README.md); the firmware embeds the same pair.
    const preview = {};
    for (const theme of ['light', 'dark']) {
      const src = path.join(rootDir, 'configs', configDir, `preview-${theme}.webp`);
      if (existsSync(src)) {
        copyFileSync(src, path.join(boardDir, `preview-${theme}.webp`));
        preview[theme] = `/boards/${id}/preview-${theme}.webp`;
      }
    }
    boards.push(Object.keys(preview).length ? { ...board, preview } : board);
  }
  // Same shape as the mock's GET /api/boards, plus the default board id.
  const defaultBoard = boards.some((board) => board.id === DEFAULT_BOARD)
    ? DEFAULT_BOARD
    : boards[0].id;
  writeFileSync(
    path.join(outDir, 'boards', 'index.json'),
    JSON.stringify({ default: defaultBoard, boards }, null, 2),
  );
  return { boards, defaultBoard };
}

function writeDemoAssets() {
  const demoDir = path.join(outDir, 'demo');
  mkdirSync(demoDir, { recursive: true });
  copyFileSync(path.join(__dirname, 'demo.js'), path.join(demoDir, 'demo.js'));
  copyFileSync(path.join(__dirname, 'demo.css'), path.join(demoDir, 'demo.css'));
  // Link-preview card referenced by og:image (see OG_IMAGE above).
  copyFileSync(path.join(__dirname, 'og.png'), path.join(demoDir, 'og.png'));
  // The option store is shared with the dev mock. It has no imports/exports on
  // purpose, so it runs as a classic script here and as a side-effect import in
  // www/server/app.js.
  copyFileSync(path.join(wwwDir, 'server', 'mockStore.js'), path.join(demoDir, 'mockStore.js'));

  const icon = readFileSync(path.join(wwwDir, 'icons', 'mp2040.svg'), 'utf8')
    .replaceAll('#bf616a', DEMO_FAVICON_COLOR);
  writeFileSync(path.join(demoDir, 'mp2040.svg'), icon);
}

// Visitor-facing bar: what this page is and how to buy one. No version/build
// label on purpose: this is a pre-purchase demo, not a build previewer. The
// inner div matches the app's 1000px column so the tag lines up with the logo.
function demoBanner() {
  return [
    '<div class="demo-banner" role="note">',
    '  <div class="demo-banner-inner">',
    '    <span class="demo-banner-tag">Demo</span>',
    '    <span class="demo-banner-text">Try the web config on an example keypad. Changes stay in your browser.</span>',
    '    <a class="demo-banner-cta" href="https://www.etsy.com/shop/thnikk" target="_blank" rel="noopener noreferrer">',
    '      <span class="icon icon-etsy" aria-hidden="true"></span>Get a keypad',
    '    </a>',
    '  </div>',
    '</div>',
  ].join('\n  ');
}

// Open Graph + Twitter tags for link previews. Scrapers require absolute
// image/url values, and most only look at the image, but the full set costs
// nothing and fixes previews in Slack, Discord, iMessage and Mastodon.
function socialMeta() {
  return [
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="MP2040">',
    `<meta property="og:title" content="${DEMO_TITLE}">`,
    `<meta property="og:description" content="${DEMO_DESCRIPTION}">`,
    `<meta property="og:url" content="${SITE_URL}/">`,
    `<meta property="og:image" content="${SITE_URL}${OG_IMAGE.path}">`,
    '<meta property="og:image:type" content="image/png">',
    `<meta property="og:image:width" content="${OG_IMAGE.width}">`,
    `<meta property="og:image:height" content="${OG_IMAGE.height}">`,
    `<meta property="og:image:alt" content="${OG_IMAGE.alt}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    // Browser chrome on mobile: the app's own page background in each theme.
    '<meta name="theme-color" content="#1c1f26" media="(prefers-color-scheme: dark)">',
    '<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">',
  ].join('\n  ');
}

// Board carousel injected at the top of the Layout page (the configurator's
// main page). demo.js builds the cards and reloads with ?board=<id>; the
// arrows sit over the faded edges of the track.
function demoBoardPicker() {
  return [
    '<div id="demo-board-picker" class="demo-board-picker" role="group" aria-label="Try another board">',
    '  <div class="demo-board-carousel">',
    '    <button type="button" class="demo-board-arrow demo-board-prev" id="demo-board-prev" aria-label="Previous boards"></button>',
    '    <div class="demo-board-track" id="demo-board-track"></div>',
    '    <button type="button" class="demo-board-arrow demo-board-next" id="demo-board-next" aria-label="Next boards"></button>',
    '  </div>',
    '</div>',
  ].join('\n      ');
}

// Board section header control, demo only: which way a click on a board key
// behaves. "Edit keys" opens the key editor (the configurator's normal
// behaviour); "Press keys" holds the key down on the simulated device, which
// drives the key highlight and LED preview.
function demoKeysSwitch() {
  return [
    '<span class="section-header-actions">',
    '  <span class="demo-keys-switch" id="demo-keys-switch" role="group" aria-label="Board click mode">',
    '    <button type="button" class="demo-keys-btn active" data-keys-mode="edit" aria-pressed="true">Edit keys</button>',
    '    <button type="button" class="demo-keys-btn" data-keys-mode="press" aria-pressed="false">Press keys</button>',
    '  </span>',
    '</span>',
  ].join('\n          ');
}

function buildHtml({ version, commit, defaultBoard }) {
  let html = readFileSync(path.join(wwwDir, 'index.html'), 'utf8');

  // Board switcher in Settings, worded for visitors rather than developers.
  html = transformDevHtml(html, {
    label: 'Try another board',
    tooltip: 'Preview the configurator for a different keypad. This demo is not connected to a device.',
    faviconHref: '/demo/mp2040.svg',
    icon: 'keyboard',
  });

  html = html
    .replace(
      '<div id="page-layout" class="page" hidden>',
      `<div id="page-layout" class="page" hidden>\n      ${demoBoardPicker()}`
    )
    .replace(
      '<span class="heading-icon icon icon-keyboard" id="board-heading-icon" aria-hidden="true"></span>Board</h2>',
      `<span class="heading-icon icon icon-keyboard" id="board-heading-icon" aria-hidden="true"></span>Board\n          ${demoKeysSwitch()}</h2>`
    );

  html = html
    .replace(
      '<title>MP2040 Config</title>',
      `<title>${DEMO_TITLE}</title>`
    )
    .replace(
      '<meta name="color-scheme" content="light dark">',
      [
        '<meta name="color-scheme" content="light dark">',
        `<meta name="description" content="${DEMO_DESCRIPTION}">`,
        socialMeta(),
      ].join('\n  ')
    )
    .replace(
      '</head>',
      [
        '  <!-- Demo only: answers /api/* from prebuilt per-board JSON. -->',
        '  <link rel="stylesheet" href="/demo/demo.css">',
        `  <script>window.MP2040_DEMO = ${JSON.stringify({ version, commit, defaultBoard })};</script>`,
        '  <script>',
        '    // Hide the first paint/reload behind the demo transition overlay.',
        '    document.documentElement.classList.add("demo-loading");',
        '    setTimeout(function () { document.documentElement.classList.remove("demo-loading"); }, 6000);',
        '  </script>',
        '  <script src="/demo/mockStore.js"></script>',
        '  <script src="/demo/demo.js"></script>',
        '</head>',
      ].join('\n')
    )
    .replace('<body>', `<body>\n  <div class="demo-transition" aria-hidden="true"></div>\n  ${demoBanner()}`);

  writeFileSync(path.join(outDir, 'index.html'), html);
  // SPA routes (/layout, /settings) have no file on Pages; serve the same page
  // and let the client-side router pick the route.
  writeFileSync(path.join(outDir, '404.html'), html);
}

// --- run --------------------------------------------------------------------
const version = gitVersion();
const commit = gitCommit();

copyWeb();
const { boards, defaultBoard } = writeBoards();
writeDemoAssets();
buildHtml({ version, commit, defaultBoard });
writeFileSync(path.join(outDir, 'CNAME'), 'demo.thnikk.moe\n');

console.log(`demo: ${boards.length} boards, default ${defaultBoard}, version ${version}${commit ? ` @ ${commit}` : ''}`);
console.log(`demo: wrote ${path.relative(process.cwd(), outDir)}/`);

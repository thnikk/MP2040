// MP2040 Configurator mock API server.
//
// Serves the same endpoints the firmware exposes (/api/getOptions,
// /api/setOptions, /api/setLedPreview, /api/getFirmwareVersion,
// /api/resetSettings, /api/reboot) plus /board.svg, using data parsed from
// the selected board's BoardConfig.h. Mounted as a Vite middleware in dev
// (see vite.config.js) or run standalone with `node server/app.js` for the
// mock API on http://localhost:8080.
//
// Board selection: VITE_MP2040_BOARD or MP2040_BOARDCONFIG env (default
// MacroPad) is the initial board; the running server can switch boards at
// runtime via GET/POST /api/board (the configurator's Settings page exposes a
// dropdown in mock mode only). getFirmwareVersion reports `mock: true` so the
// UI can distinguish the mock from a real board. VITE_FAKE_UPDATE (e.g.
// "v9.9.9") makes the mock report an old version plus a fake latest release so
// the welcome page's update card can be tested without GitHub access.
// VITE_FAKE_LATENCY (e.g. "800") delays every /api/* response by that many ms
// so the loading state is easy to see while testing.

import express from 'express';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { findBoardConfigDir, listBoardConfigs, parseBoardConfig } from './parseBoardConfig.js';
import { buildOptions } from './boardOptions.js';
// Side effect only: exposes the shared store factory used by both this mock and
// the static demo on globalThis (see mockStore.js for why it isn't a module).
import './mockStore.js';

const { createStore } = globalThis.MP2040MockStore;

// Dev-only HTML customizations (board switcher + dev-colored favicon) live in
// mockHtml.js so the static demo build can use them without pulling in Express;
// re-exported here for the vite.config.js transformIndexHtml plugin, which keeps
// the page flowing through Vite's transform (HMR client injection). Never ships
// in the firmware: makefsdata.py embeds www/ without the Vite tooling.
export { transformDevHtml } from './mockHtml.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..', '..');

let boardId = (
  process.env.VITE_MP2040_BOARD || process.env.MP2040_BOARDCONFIG || 'MacroPad'
).toLowerCase();

const configDir = findBoardConfigDir(boardId, rootDir);
let board = parseBoardConfig(configDir, rootDir);
// Use the canonical config directory name so /api/board ids match the ids in
// /api/boards (dropdown preselection).
boardId = configDir || boardId;

console.log(`MP2040 mock server → board: ${board?.boardConfigLabel ?? boardId}`);

let store = null;

// The options store for the active board, seeded on first use. Dropped by
// loadBoard() so a board switch starts from the new board's defaults.
function getStore() {
  if (!store) store = createStore(buildOptions(board));
  return store;
}

// Switch the active mock board: re-parse its BoardConfig.h and drop the store
// (the options are board-specific: key count, keycodes, LED layout, matrix).
// Request handlers read `board` at request time, so no other state needs
// rebuilding. Returns false if the id doesn't match a board config.
function loadBoard(id) {
  const dir = findBoardConfigDir(id, rootDir);
  if (!dir) return false;
  boardId = dir;
  board = parseBoardConfig(dir, rootDir);
  store = null;
  return true;
}

export function createMockApp() {
  const app = express();
  app.use(express.json());
  // The firmware sends no ETags; without this Express would answer every
  // repeated GET (e.g. the /api/getPinState long-poll) with a 304 instead
  // of the JSON body.
  app.set('etag', false);

  // Optional fake latency (ms) for /api/* so the loading state is easy to see.
  // Controlled by VITE_FAKE_LATENCY (e.g. "800"); defaults to 0 (no delay).
  const fakeLatency = Math.max(0, parseInt(process.env.VITE_FAKE_LATENCY || '0', 10) || 0);
  if (fakeLatency) {
    app.use('/api', (req, res, next) => setTimeout(next, fakeLatency));
  }

  app.get('/api/getOptions', (req, res) => {
    res.send(getStore().getOptions());
  });

  // Mock-only board switcher. The real board never exposes these endpoints.
  app.get('/api/boards', (req, res) => {
    res.send(listBoardConfigs(rootDir));
  });

  app.get('/api/board', (req, res) => {
    res.send({ board: boardId, boardConfigLabel: board?.boardConfigLabel ?? boardId });
  });

  app.post('/api/board', (req, res) => {
    const id = req.body?.board;
    if (typeof id !== 'string' || !loadBoard(id)) {
      res.status(404).send({ error: `Unknown board '${id}'` });
      return;
    }
    console.log(`MP2040 mock server → board: ${board?.boardConfigLabel ?? boardId}`);
    res.send({ board: boardId, boardConfigLabel: board?.boardConfigLabel ?? boardId });
  });

  app.post('/api/setOptions', (req, res) => {
    res.send(getStore().setOptions(req.body || {}));
  });

  app.post('/api/setLedPreview', (req, res) => {
    res.send(getStore().setLedPreview(req.body?.led || {}));
  });

  app.get('/api/getPinState', (req, res) => {
    // The real board parks the request and only answers when the key state
    // changes (WebConfig::loop()). The mock has no buttons, so it never
    // changes: hold the connection open without responding.
  });

  app.get('/api/getFirmwareVersion', (req, res) => {
    // VITE_FAKE_UPDATE (e.g. "v9.9.9") lets the welcome page's update card be
    // tested in mock mode: the server reports an old released version and a
    // fake "latest" release, so the card shows without a real GitHub release
    // or any network access.
    const fakeUpdate = process.env.VITE_FAKE_UPDATE;
    res.send({
      firmwareVersion: fakeUpdate ? 'v0.1.0' : 'dev',
      gitCommit: fakeUpdate ? 'v0.1.0' : 'mock',
      boardLabel: board?.boardConfigLabel ?? boardId,
      // Mock firmware's build year: mimic a freshly compiled firmware.
      buildYear: String(new Date().getFullYear()),
      // Lets the configurator show the mock-only board switcher. The real
      // board never returns this field.
      mock: true,
      // Mock-only: the fake latest release to compare against.
      ...(fakeUpdate ? { fakeLatestVersion: fakeUpdate } : {}),
    });
  });

  app.post('/api/resetSettings', (req, res) => {
    // The board wipes flash and reboots; the mock keeps serving, so drop the
    // in-memory state instead. The UI reloads on its own after a real reboot.
    getStore().reset();
    res.send({ success: true });
  });

  app.post('/api/reboot', (req, res) => res.send({ success: true }));

  app.get('/board.svg', (req, res) => {
    if (board?.svgPath) {
      res.type('image/svg+xml').send(readFileSync(board.svgPath));
    } else {
      res.status(404).send('not found');
    }
  });

  // Landing-page product renders (see tools/svg-render/README.md). Optional,
  // like the firmware's: a board without them just shows the plain hero.
  for (const theme of ['light', 'dark']) {
    app.get(`/board-preview-${theme}.webp`, (req, res) => {
      const preview = path.join(rootDir, 'configs', boardId, `preview-${theme}.webp`);
      if (existsSync(preview)) {
        res.type('image/webp').send(readFileSync(preview));
      } else {
        res.status(404).send('not found');
      }
    });
  }

  return app;
}

// Run standalone when executed directly.
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const port = process.env.PORT || 8080;
  createMockApp().listen(port, () => {
    console.log(`MP2040 mock API listening at http://localhost:${port}`);
  });
}

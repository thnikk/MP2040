// Renders listing clips for the boards that are on sale.
//
//   node tools/capture/render.mjs                       # all boards below
//   node tools/capture/render.mjs --boards MegaTouch    # one board
//   node tools/capture/render.mjs --theme light --webm
//
// Starts the Vite mock once, renders each board against it (switching boards
// over the mock's own API), and writes build/capture/<board>.mp4 plus a poster
// JPEG. Nothing here is part of the firmware or the demo build.

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Capture, connect, encode, launchBrowser } from './harness.mjs';
import { runScene } from './scenes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const wwwDir = path.join(rootDir, 'www');

// Everything currently sold, minus the mirrored variants (an option on the
// normal listings) and the models that are not listed.
const DEFAULT_BOARDS = [
  '2k', '2kw', '4kw', '4kMegaTouch', 'MegaTouch', 'MiniTouch',
  'Fightboard', 'Fightboard-b', 'Springboard',
];

const VITE_PORT = 1360;
const CDP_PORT = 9340;

function parseArgs(argv) {
  const opts = {
    boards: DEFAULT_BOARDS,
    out: path.join(rootDir, 'build', 'capture'),
    width: 1620,
    height: 1080,
    fps: 30,
    theme: 'dark',
    speed: 1,
    cut: 'listing',
    webm: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--boards') {
      opts.boards = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--width') opts.width = Number(argv[++i]);
    else if (arg === '--height') opts.height = Number(argv[++i]);
    else if (arg === '--fps') opts.fps = Number(argv[++i]);
    else if (arg === '--theme') opts.theme = argv[++i];
    else if (arg === '--speed') opts.speed = Number(argv[++i]);
    else if (arg === '--cut') opts.cut = argv[++i];
    else if (arg === '--webm') opts.webm = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Release version for the footer, without the +N commit count or the hash:
// v1.4.0+25 -> v1.4.0. Untagged checkouts have no release to name.
function releaseVersion() {
  try {
    const described = execFileSync('git', ['describe', '--tags', '--always', '--abbrev=7'], {
      cwd: rootDir, encoding: 'utf8',
    }).trim();
    const version = described.replace(/-(\d+)-g[0-9a-f]+$/, '+$1');
    return /^v/.test(version) ? version.split('+')[0] : 'dev';
  } catch {
    return 'dev';
  }
}

async function waitForServer(base, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/getOptions`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await sleep(250);
  }
  throw new Error('Vite mock did not start');
}

async function switchBoard(base, board) {
  const res = await fetch(`${base}/api/board`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ board }),
  });
  if (!res.ok) throw new Error(`Cannot switch mock to ${board}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const base = `http://127.0.0.1:${VITE_PORT}`;
  // A leftover browser/server from an interrupted run would silently serve the
  // old page and old overlay, so refuse to start on top of them.
  for (const port of [VITE_PORT, CDP_PORT]) {
    const inUse = await fetch(`http://127.0.0.1:${port}/json/version`).then(() => true).catch(() => false)
      || await fetch(`http://127.0.0.1:${port}/api/getOptions`).then(() => true).catch(() => false);
    if (inUse) throw new Error(`Port ${port} is already in use; stop the other run first`);
  }
  mkdirSync(opts.out, { recursive: true });

  // --host 127.0.0.1: Vite otherwise binds localhost to ::1 only, which the
  // 127.0.0.1 health check below cannot reach.
  const server = spawn('npm', ['run', 'dev', '--', '--port', String(VITE_PORT), '--host', '127.0.0.1'], {
    cwd: wwwDir,
    env: { ...process.env, VITE_MP2040_BOARD: opts.boards[0] },
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
  });
  let serverLog = '';
  server.stderr.on('data', (d) => { serverLog += d; });

  const browser = launchBrowser(CDP_PORT);
  // Both spawn children (vite, renderer processes), so kill the whole group.
  const cleanup = () => {
    for (const child of [server, browser.child]) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });

  try {
    await waitForServer(base);
    const cdp = await connect(CDP_PORT);
    const cap = new Capture(cdp, { ...opts, version: releaseVersion() });
    await cap.setup({ theme: opts.theme });

    for (const board of opts.boards) {
      const started = Date.now();
      await switchBoard(base, board);
      await cap.goto(`${base}/layout`);
      const sceneStart = Date.now();
      await cap.startRecording();
      let frames;
      try {
        await runScene(cap, { boardId: board, cut: opts.cut });
      } finally {
        const stopWall = Date.now();
        frames = await cap.stopRecording();
        if (process.env.CAP_DEBUG) {
          console.error(`  [debug] ${board}: ${frames.length} frames, `
            + `t0=${frames[0]?.t.toFixed(2)} tN=${frames.at(-1)?.t.toFixed(2)} `
            + `span=${((frames.at(-1)?.t ?? 0) - (frames[0]?.t ?? 0)).toFixed(2)}s `
            + `scene=${((stopWall - sceneStart) / 1000).toFixed(2)}s`);
        }
      }
      const out = path.join(opts.out, board);
      const { seconds } = await encode(frames, out, {
        fps: opts.fps,
        speed: opts.speed,
        webm: opts.webm,
      });
      const size = statSync(`${out}.mp4`).size;
      console.log(
        `${board.padEnd(14)} ${frames.length.toString().padStart(4)} frames  `
        + `${seconds.toFixed(1)}s  ${(size / 1024 / 1024).toFixed(1)} MB  `
        + `(${((Date.now() - started) / 1000).toFixed(0)}s wall)`,
      );
    }
  } catch (error) {
    console.error('capture failed:', error.message);
    if (serverLog) console.error(serverLog.slice(-1500));
    cleanup();
    process.exit(1);
  }

  cleanup();
}

main();

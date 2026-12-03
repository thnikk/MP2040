// Renders listing clips for the boards that are on sale.
//
//   node tools/capture/render.mjs                          # all boards, 3 workers
//   node tools/capture/render.mjs --boards MegaTouch       # one board
//   node tools/capture/render.mjs --pace 0.68              # 15s listing cut
//   node tools/capture/render.mjs --fit                    # fill the 3:2 frame
//   node tools/capture/render.mjs --theme light --webm
//
// Each worker owns a Vite mock and a headless Chromium on its own ports, so
// boards render in parallel. Within a worker the mock is switched between
// boards via POST /api/board rather than restarted. Nothing here is part of
// the firmware or the demo build.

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

// First port of each range; worker i uses VITE_PORT + i and CDP_PORT + i.
const VITE_PORT = 1360;
const CDP_PORT = 9340;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const opts = {
    boards: DEFAULT_BOARDS,
    out: path.join(rootDir, 'build', 'capture'),
    width: 1620,
    height: 1080,
    fps: 30,
    theme: 'dark',
    speed: 1,
    // Capture pacing. 0.64 leaves headroom under the 15s listing cap even with
    // the mode tour in; `--pace 1` records at real time (~20s).
    pace: 0.64,
    cut: 'listing',
    jobs: 3,
    loopFade: 0,
    fit: false,
    fitMax: 0,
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
    else if (arg === '--pace') opts.pace = Number(argv[++i]);
    else if (arg === '--cut') opts.cut = argv[++i];
    else if (arg === '--jobs') opts.jobs = Number(argv[++i]);
    else if (arg === '--loop') opts.loopFade = 0.35;
    else if (arg === '--fit') opts.fit = true;
    else if (arg === '--fit-max') {
      opts.fit = true;
      opts.fitMax = Number(argv[++i]);
    } else if (arg === '--webm') opts.webm = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!(opts.pace > 0) || !(opts.speed > 0)) throw new Error('Pace and speed must be positive');
  if (!(opts.fitMax >= 0)) throw new Error('--fit-max must be a number >= 0');
  if (opts.fit && Math.abs(opts.width / opts.height - 1.5) > 0.001) {
    throw new Error('--fit needs a 3:2 output (for example 1620x1080)');
  }
  opts.jobs = Math.max(1, Math.min(opts.jobs, opts.boards.length));
  return opts;
}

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

async function portInUse(port) {
  const probe = async (pathname) => fetch(`http://127.0.0.1:${port}${pathname}`)
    .then(() => true)
    .catch(() => false);
  return (await probe('/json/version')) || (await probe('/api/getOptions'));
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
  throw new Error(`Vite mock did not start on ${base}`);
}

async function switchBoard(base, board) {
  const res = await fetch(`${base}/api/board`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ board }),
  });
  if (!res.ok) throw new Error(`Cannot switch mock to ${board}`);
}

// Encoded duration, which is what the listing cap applies to (the frame
// durations add up to slightly less than the CFR file).
function mp4Duration(file) {
  try {
    return Number(execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=duration', '-of', 'csv=p=0', file,
    ], { encoding: 'utf8' }).trim());
  } catch {
    return 0;
  }
}

async function renderBoard(cap, board, opts, base) {
  const started = Date.now();
  await switchBoard(base, board);
  await cap.goto(`${base}/layout`);
  await cap.startRecording();
  let frames;
  try {
    await runScene(cap, { boardId: board, cut: opts.cut });
  } finally {
    const stopWall = Date.now();
    frames = await cap.stopRecording();
    if (process.env.CAP_DEBUG) {
      console.error(`  [debug] ${board}: ${frames.length} frames, `
        + `span=${((frames.at(-1)?.t ?? 0) - (frames[0]?.t ?? 0)).toFixed(2)}s `
        + `scene=${((stopWall - started) / 1000).toFixed(2)}s`);
    }
  }
  const out = path.join(opts.out, board);
  await encode(frames, out, {
    fps: opts.fps,
    speed: opts.speed,
    loopFade: opts.loopFade,
    webm: opts.webm,
  });
  const seconds = mp4Duration(`${out}.mp4`);
  const size = statSync(`${out}.mp4`).size;
  return {
    board,
    frames: frames.length,
    seconds,
    size,
    wall: (Date.now() - started) / 1000,
  };
}

async function runWorker({ boards, index, opts, version }) {
  const vitePort = VITE_PORT + index;
  const cdpPort = CDP_PORT + index;
  const base = `http://127.0.0.1:${vitePort}`;

  for (const port of [vitePort, cdpPort]) {
    if (await portInUse(port)) {
      throw new Error(`Port ${port} is already in use; stop the other run first`);
    }
  }

  // --host 127.0.0.1: Vite otherwise binds localhost to ::1 only, which the
  // 127.0.0.1 health check below cannot reach.
  const server = spawn('npm', [
    'run', 'dev', '--', '--port', String(vitePort), '--host', '127.0.0.1',
  ], {
    cwd: wwwDir,
    env: { ...process.env, VITE_MP2040_BOARD: boards[0] },
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
  });
  let serverLog = '';
  server.stderr.on('data', (d) => { serverLog += d; });

  const browser = launchBrowser(cdpPort);
  let cdp = null;
  // Both spawn children (vite, renderer processes), so kill the whole group.
  const cleanup = () => {
    for (const child of [server, browser.child]) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
  };

  try {
    await waitForServer(base);
    cdp = await connect(cdpPort);
    const cap = new Capture(cdp, { ...opts, version });
    await cap.setup({ theme: opts.theme });

    const results = [];
    for (const board of boards) {
      const result = await renderBoard(cap, board, opts, base);
      console.log(
        `  ${result.board.padEnd(14)} ${String(result.frames).padStart(4)} frames  `
        + `${result.seconds.toFixed(1)}s  ${(result.size / 1024 / 1024).toFixed(1)} MB  `
        + `(${result.wall.toFixed(0)}s wall)`,
      );
      results.push(result);
    }
    return results;
  } catch (error) {
    if (serverLog) console.error(serverLog.slice(-1500));
    throw new Error(`worker ${index + 1} (${boards.join(', ')}): ${error.message}`);
  } finally {
    // An open debugger socket keeps the event loop alive after the work is done.
    if (cdp) cdp.close();
    cleanup();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.out, { recursive: true });
  const version = releaseVersion();

  // Round-robin so each worker gets a similar mix of short and long boards.
  const buckets = Array.from({ length: opts.jobs }, () => []);
  opts.boards.forEach((board, i) => buckets[i % opts.jobs].push(board));

  const started = Date.now();
  const settled = await Promise.allSettled(buckets.map((boards, index) => (
    runWorker({ boards, index, opts, version })
  )));

  const results = [];
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') results.push(...outcome.value);
    else console.error(outcome.reason.message);
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(0);
  console.log(`\n${results.length}/${opts.boards.length} clips in ${elapsed}s `
    + `(${opts.jobs} worker${opts.jobs === 1 ? '' : 's'}, pace ${opts.pace}, speed ${opts.speed}`
    + `${opts.fit ? ', fit' : ''})`);
  for (const r of results.sort((a, b) => a.board.localeCompare(b.board))) {
    const over = r.seconds > 15 ? '  OVER 15s' : '';
    console.log(`  ${r.board.padEnd(14)} ${r.seconds.toFixed(2)}s  ${(r.size / 1024 / 1024).toFixed(1)} MB${over}`);
  }

  process.exit(results.length === opts.boards.length ? 0 : 1);
}

main();

// Headless capture harness: drives the configurator over CDP, records the page
// with Page.startScreencast, and encodes the frames to MP4/WebM with ffmpeg.
//
// Headless Chromium never paints a mouse cursor, so the pointer in the video is
// an injected overlay. Input is still dispatched as real CDP mouse events, so
// hover states, clicks and focus behave exactly as they do for a user; the
// overlay is only what the recording shows.

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Palette for the capture-only picker; Nord accents plus a couple of bright
// colours so a pick reads clearly on the board graphic.
const SWATCHES = [
  '#eceff4', '#ffffff', '#3ec7d8', '#88c0d0', '#81a1c1', '#5e81ac',
  '#a3be8c', '#8fbcbb', '#ebcb8b', '#d08770', '#b48ead', '#bf616a',
];

// ---------------------------------------------------------------- CDP client
export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) fn(msg.params);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  async waitFor(selector, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await this.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`)) return;
      } catch {
        // mid-navigation
      }
      await sleep(120);
    }
    throw new Error(`Timed out waiting for ${selector}`);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

export async function connect(port) {
  let info = null;
  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      info = list.find((t) => t.type === 'page');
      if (info) break;
    } catch {
      // browser still starting
    }
    await sleep(200);
  }
  if (!info) throw new Error(`No debuggable page on port ${port}`);
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  return new CDP(ws);
}

export function launchBrowser(port) {
  const profileDir = mkdtempSync(path.join(tmpdir(), 'mp2040-capture-'));
  const child = spawn('chromium', [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: 'ignore', detached: true });

  return {
    child,
    async dispose() {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
      await sleep(300);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      rmSync(profileDir, { recursive: true, force: true });
    },
  };
}

// ------------------------------------------------------------------- overlay
// Pointer + ripple. Installed after every full page load.
function installOverlay() {
  // Idempotent: a capture may reuse a page that already carries an older
  // overlay, so rebuild it rather than trusting what is there.
  document.getElementById('cap-cursor')?.remove();
  document.getElementById('cap-ripple')?.remove();
  const style = document.createElement('style');
  style.textContent = `
    /* Overlays are siblings of <body>, outside the --fit transform, so their
       coordinates stay in output pixels and getBoundingClientRect lines up. */
    #cap-cursor { position: fixed; left: 0; top: 0; width: 26px; height: 30px;
      z-index: 2147483647; pointer-events: none; margin: -2px 0 0 -2px;
      filter: drop-shadow(0 2px 4px rgba(0,0,0,.45)); }
    #cap-ripple { position: fixed; z-index: 2147483646; pointer-events: none;
      width: 44px; height: 44px; margin: -22px 0 0 -22px; border-radius: 50%;
      border: 3px solid rgba(255,255,255,.9); box-shadow: 0 0 0 2px rgba(0,0,0,.25);
      opacity: 0; }
    #cap-ripple.go { animation: cap-ripple 420ms ease-out; }
    @keyframes cap-ripple {
      0%   { opacity: .95; transform: scale(.35); }
      100% { opacity: 0;   transform: scale(1.15); }
    }
    #mock-board-section, .nav-reboot { display: none !important; }
    html { scroll-behavior: smooth; }

    /* Step title card: always horizontally centred, semi-transparent black so
       it reads over any content. Never intercepts input (CDP hit-testing
       passes through) and sits above the cursor so it can cover it. */
    #cap-card {
      position: fixed;
      left: 50%;
      translate: -50% 0;
      z-index: 2147483648;
      pointer-events: none;
      max-width: 82vw;
      padding: 18px 44px;
      border-radius: 22px;
      background: rgba(0, 0, 0, .62);
      color: #fff;
      font-family: 'Nunito', system-ui, sans-serif;
      font-weight: 400;
      /* Sized for a phone-sized viewport: at 3:2 downscaled to ~390px this is
         still ~14px of text, so the title survives the listing carousel. */
      font-size: 60px;
      line-height: 1.15;
      box-shadow: 0 18px 46px rgba(0, 0, 0, .5);
      opacity: 0;
      transform: translateY(10px);
      transition: opacity .18s ease, transform .18s ease;
    }
    #cap-card.show { opacity: 1; transform: translateY(0); }
    /* Full-width lower third: at 60px the text is too wide to float over the
       page without covering the Discard/Save row, so the bottom anchor spans
       the frame and sits over the footer (decorative) instead. */
    #cap-card.at-bottom {
      left: 0;
      right: 0;
      translate: none;
      bottom: 0;
      max-width: none;
      padding: 20px 0;
      border-radius: 22px 22px 0 0;
      text-align: center;
      /* The bar sits over the footer, so blur what is behind it instead of
         going opaque: keeps the semi-transparent look without the version row
         ghosting through the text. */
      background: rgba(0, 0, 0, .62);
      -webkit-backdrop-filter: blur(14px);
      backdrop-filter: blur(14px);
    }
    #cap-card.at-top { top: 88px; }

    /* Capture-only colour picker. The app uses a native <input type=color>,
       whose OS dialog Chromium never paints into the recorded surface, so the
       video shows this instead; a swatch click writes the app's real input and
       fires its input event, so the LED change itself is genuine. */
    #cap-picker {
      position: fixed;
      z-index: 2147483646;
      display: none;
      grid-template-columns: repeat(6, 28px);
      gap: 10px;
      padding: 12px;
      border-radius: 14px;
      border: 1px solid var(--card-border);
      background: var(--card-bg);
      box-shadow: 0 16px 44px rgba(0, 0, 0, .55);
    }
    #cap-picker.show { display: grid; }
    #cap-picker .cap-swatch {
      width: 28px;
      height: 28px;
      padding: 0;
      border-radius: 50%;
      border: 2px solid transparent;
      cursor: pointer;
    }
    #cap-picker .cap-swatch.sel {
      border-color: #fff;
      box-shadow: 0 0 0 2px rgba(0, 0, 0, .45);
    }
  `;
  document.head.appendChild(style);

  const cursor = document.createElement('div');
  cursor.id = 'cap-cursor';
  cursor.innerHTML = `<svg viewBox="0 0 24 28" width="26" height="30">
    <path d="M4 2 L4 21 L9.4 16.2 L12.6 23.4 L16 21.8 L12.9 14.8 L19.4 14.3 Z"
      fill="#ffffff" stroke="#101418" stroke-width="1.5" stroke-linejoin="round"/>
  </svg>`;
  const ripple = document.createElement('div');
  ripple.id = 'cap-ripple';
  const card = document.createElement('div');
  card.id = 'cap-card';
  card.className = 'at-bottom';
  document.documentElement.appendChild(cursor);
  document.documentElement.appendChild(ripple);
  document.documentElement.appendChild(card);
  const picker = document.createElement('div');
  picker.id = 'cap-picker';
  document.documentElement.appendChild(picker);
  let pickerTarget = null;
  // Keep the app's own popover open: it closes on outside mousedown, and a
  // closed popover ignores the input event we are about to fire.
  picker.addEventListener('mousedown', (e) => e.stopPropagation());
  picker.addEventListener('click', (e) => {
    const swatch = e.target.closest ? e.target.closest('.cap-swatch') : null;
    if (!swatch || !pickerTarget) return;
    const input = document.querySelector(pickerTarget);
    if (input) {
      input.value = swatch.dataset.c;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    picker.classList.remove('show');
    pickerTarget = null;
  });
  window.__capPickerOpen = ({ target, value, swatches, x, y }) => {
    pickerTarget = target;
    picker.innerHTML = swatches.map((c) => (
      `<button class="cap-swatch${c === value ? ' sel' : ''}" data-c="${c}" style="background:${c}"></button>`
    )).join('');
    picker.classList.add('show');
    const w = picker.offsetWidth;
    const h = picker.offsetHeight;
    let left = x + 14;
    let top = y + 14;
    if (left + w > innerWidth - 12) left = x - w - 14;
    if (top + h > innerHeight - 12) top = y - h - 14;
    picker.style.left = `${Math.max(12, left)}px`;
    picker.style.top = `${Math.max(12, top)}px`;
  };
  window.__capPickerClose = () => {
    picker.classList.remove('show');
    pickerTarget = null;
  };

  window.__capCard = (text, at) => {
    card.textContent = text;
    card.className = `at-${at || 'bottom'} show`;
  };
  window.__capCardHide = () => card.classList.remove('show');
  window.__capSetCursor = (x, y) => {
    window.__capPos = { x, y };
    cursor.style.transform = `translate(${x}px, ${y}px)`;
  };
  // Animate entirely in the page: one CDP round trip per move instead of one
  // per 16ms step, which keeps the recorded motion smooth and the timeline
  // predictable. Resolves when the cursor lands.
  window.__capAnimateTo = (x, y, ms) => new Promise((resolve) => {
    const from = window.__capPos || { x, y };
    const start = performance.now();
    const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2);
    const tick = (now) => {
      const t = Math.min(1, (now - start) / Math.max(1, ms));
      const k = ease(t);
      window.__capSetCursor(from.x + (x - from.x) * k, from.y + (y - from.y) * k);
      if (t < 1) requestAnimationFrame(tick);
      else resolve(true);
    };
    requestAnimationFrame(tick);
  });
  window.__capRipple = (x, y) => {
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    ripple.classList.remove('go');
    void ripple.offsetWidth;
    ripple.classList.add('go');
  };
}

// -------------------------------------------------------------- page driver
export class Capture {
  constructor(cdp, {
    width, height, fps, version, pace = 1, fit = false, fitMax = 0,
  }) {
    this.cdp = cdp;
    // Output size: the screencast caps and the 3:2 target. `width`/`height`
    // are the live viewport, which `--fit` shrinks per board.
    this.outWidth = width;
    this.outHeight = height;
    this.fit = fit;
    this.fitMax = fitMax;
    this.width = width;
    this.height = height;
    this.fps = fps;
    this.version = version;
    // Capture pacing: compressing here shortens the recorded wall time, which
    // is the only real cost of a render. `--speed` at encode time is kept for
    // post-hoc changes but does not save any capture time.
    this.pace = pace;
    this.pos = { x: width * 0.55, y: height * 0.7 };
    this.frames = [];
    this.recording = false;
  }

  async setViewport(width, height) {
    this.width = width;
    this.height = height;
    await this.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
  }

  async setup({ theme = 'dark' } = {}) {
    const { cdp } = this;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await this.setViewport(this.outWidth, this.outHeight);
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: theme }],
    });
  }

  // Natural height of the Layout page (nav + main + footer) at the output
  // viewport. Measured from the page itself rather than the actions row, which
  // is sticky and reports the viewport bottom once the content overflows.
  async pageHeight() {
    const p = await this.cdp.evaluate(`(() => {
      const nav = document.querySelector('.navigation');
      const page = document.querySelector('#page-layout');
      const main = document.querySelector('main');
      const footer = document.querySelector('footer.footer');
      if (!nav || !page || !main || !footer) return null;
      const cs = getComputedStyle(main);
      return {
        nav: nav.getBoundingClientRect().height,
        page: page.getBoundingClientRect().height,
        padTop: parseFloat(cs.paddingTop) || 0,
        padBottom: parseFloat(cs.paddingBottom) || 0,
        footer: footer.getBoundingClientRect().height,
      };
    })()`);
    if (!p) return null;
    return p.nav + p.padTop + p.page + p.padBottom + p.footer;
  }

  // Scale the page up so it fills the frame instead of leaving a band above
  // the footer. A transform is used rather than a smaller emulated viewport:
  // the screencast captures at CSS-viewport size, so shrinking the viewport
  // lowers the file resolution. The layout viewport stays 1620x1080 and the
  // body lays out at the inverse size, which keeps vh-based rules (the key
  // modal's 90vh cap) at their normal values.
  async applyFit() {
    const natural = await this.pageHeight();
    if (!(natural > 0)) return;
    let scale = this.fitMax > 0
      ? Math.min(this.outHeight / natural, this.fitMax)
      : this.outHeight / natural;

    const apply = (s) => this.cdp.evaluate(`(() => {
      document.getElementById('cap-fit')?.remove();
      const st = document.createElement('style');
      st.id = 'cap-fit';
      st.textContent = \`
        html { background: var(--page-bg) !important; }
        body {
          width: ${this.outWidth / s}px !important;
          min-height: ${this.outHeight / s}px !important;
          transform: scale(${s});
          transform-origin: top left;
        }
      \`;
      document.head.appendChild(st);
      return true;
    })()`);

    for (let i = 0; i < 3; i += 1) {
      await apply(scale);
      // Let the app's resize handlers settle before trusting the result.
      await this.cdp.evaluate(
        'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
      );
      await sleep(120);
      // A pixel of subpixel rounding is harmless; a taller page means the
      // measured height was short and the scale needs to come down.
      const bottom = await this.cdp.evaluate(
        "document.querySelector('footer.footer').getBoundingClientRect().bottom",
      );
      if (bottom <= this.outHeight + 0.5 || this.fitMax > 0) break;
      scale = this.outHeight / (bottom / scale);
    }
    if (process.env.CAP_DEBUG) {
      console.error(`  [fit] scale ${scale.toFixed(3)} `
        + `(body ${(this.outWidth / scale).toFixed(1)}x${(this.outHeight / scale).toFixed(1)})`);
    }
  }

  async goto(url) {
    // Clear stored drafts before the app loads, instead of loading once just to
    // clear localStorage and loading again: one navigation instead of two.
    try {
      await this.cdp.send('Storage.clearDataForOrigin', {
        origin: new URL(url).origin,
        storageTypes: 'local_storage',
      });
    } catch {
      // Storage domain unavailable: the app will simply restore a draft.
    }
    await this.cdp.send('Page.navigate', { url });
    await this.cdp.waitFor('#page-layout:not([hidden])');
    await this.cdp.waitFor('#board-panel svg');
    await sleep(300);
    await this.cdp.evaluate('document.fonts.ready.then(() => true)');
    // A fallback font would silently change every label in the video.
    if (!await this.cdp.evaluate("document.fonts.check('16px Nunito')")) {
      throw new Error('Nunito did not load; refusing to record with a fallback font');
    }
    await this.cdp.evaluate(`(${installOverlay.toString()})()`);
    // The mock reports `dev · mock`; show the release this was recorded from
    // instead. Never hide the element: it holds the footer's left flex slot, so
    // removing it silently un-centres the theme switch.
    if (this.version) {
      await this.cdp.evaluate(`(() => {
        const el = document.getElementById('footer-version');
        if (el) el.textContent = ${JSON.stringify(this.version)};
        return true;
      })()`);
    }
    if (this.fit) await this.applyFit();
    await this.cdp.evaluate(
      `window.__capSetCursor(${this.pos.x}, ${this.pos.y}); true`,
    );
  }

  async startRecording() {
    const { cdp } = this;
    this.frames = [];
    this.recording = true;
    // Register once: a listener added per recording would stack, and the second
    // board would push every frame twice (which doubled its length).
    if (!this.screencastHooked) {
      this.screencastHooked = true;
      cdp.on('Page.screencastFrame', (frame) => {
        if (!this.recording) return;
        this.frames.push({ data: frame.data, t: Number(frame.metadata.timestamp) });
        cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
      });
    }
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 92,
      maxWidth: this.outWidth,
      maxHeight: this.outHeight,
      everyNthFrame: 1,
    });
  }

  async stopRecording() {
    this.recording = false;
    await this.cdp.send('Page.stopScreencast');
    return this.frames;
  }

  // ---------------------------------------------------------------- actions
  async rect(selector) {
    return this.cdp.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })()`);
  }

  async centerOf(selector) {
    let box = await this.rect(selector);
    if (!box) throw new Error(`No element for ${selector}`);
    const offscreen = box.y < 80 || box.y > this.height - 80;
    if (offscreen) {
      await this.scrollIntoView(selector);
      box = await this.rect(selector);
    }
    return { x: box.x, y: box.y };
  }

  async moveTo(selector, ms = 520) {
    const { x, y } = await this.centerOf(selector);
    await this.moveToPoint(x, y, ms);
  }

  async moveToPoint(x, y, ms = 420) {
    const duration = this.scaled(ms, 120);
    await this.cdp.evaluate(`window.__capAnimateTo(${x}, ${y}, ${duration})`);
    this.pos = { x, y };
    // One real move at the destination so :hover and tooltips behave.
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x, y, buttons: 0,
    });
  }

  async click(selector, { move = 380, settle = 260 } = {}) {
    await this.moveTo(selector, move);
    await sleep(this.scaled(60));
    const { x, y } = this.pos;
    await this.cdp.evaluate(`window.__capRipple(${x}, ${y}); true`);
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
    });
    await sleep(this.scaled(70, 40));
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
    });
    await sleep(this.scaled(settle));
  }

  // Press, move in real steps (so the widget follows the pointer), release.
  // Used for PillSlider drags, which listen to mousedown/mousemove/mouseup.
  async drag(fromX, fromY, toX, toY, { ms = 700, steps = 18, settle = 250 } = {}) {
    await this.moveToPoint(fromX, fromY, 380);
    await this.cdp.evaluate(`window.__capRipple(${fromX}, ${fromY}); true`);
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: fromX, y: fromY, button: 'left', buttons: 1, clickCount: 1,
    });
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const x = fromX + (toX - fromX) * t;
      const y = fromY + (toY - fromY) * t;
      await this.cdp.evaluate(`window.__capSetCursor(${x}, ${y}); true`);
      await this.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x, y, button: 'left', buttons: 1,
      });
      await sleep(this.scaled(ms / steps, 4));
    }
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: toX, y: toY, button: 'left', buttons: 0, clickCount: 1,
    });
    this.pos = { x: toX, y: toY };
    await sleep(this.scaled(settle));
  }

  async clickPoint(x, y, settle = 240) {
    await this.moveToPoint(x, y, 320);
    await this.cdp.evaluate(`window.__capRipple(${x}, ${y}); true`);
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
    });
    await sleep(this.scaled(60, 40));
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
    });
    await sleep(this.scaled(settle));
  }

  async scrollIntoView(selector) {
    await this.cdp.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return true;
    })()`);
    await sleep(this.scaled(650, 220));
  }

  // Capture-only colour picker: anchored at a control, writes to the app's
  // real colour input when a swatch is clicked.
  async pickerOpen({ at, target, value }) {
    const box = await this.rect(at);
    if (!box) throw new Error(`No picker anchor for ${at}`);
    await this.cdp.evaluate(`window.__capPickerOpen(${JSON.stringify({
      target,
      value,
      swatches: SWATCHES,
      x: box.x,
      y: box.y,
    })})`);
    await sleep(this.scaled(250, 150));
  }

  async pickerSwatch(hex, { move = 520 } = {}) {
    const box = await this.rect(`#cap-picker .cap-swatch[data-c="${hex}"]`);
    if (!box) throw new Error(`No swatch ${hex}`);
    await this.moveToPoint(box.x, box.y, move);
    await this.clickPoint(box.x, box.y, 380);
  }

  // Step title card. Position is chosen by the scene per beat.
  async card(text, { at = 'bottom' } = {}) {
    await this.cdp.evaluate(`window.__capCard(${JSON.stringify(text)}, ${JSON.stringify(at)})`);
    await sleep(this.scaled(180, 120));
  }

  async cardHide() {
    await this.cdp.evaluate('window.__capCardHide()');
    await sleep(this.scaled(160, 110));
  }

  // Scale a duration by the capture pace, with a floor so short waits still
  // cover CSS transitions (which do not scale).
  scaled(ms, floor = 60) {
    return Math.max(floor, ms * this.pace);
  }

  async sleep(ms) {
    await sleep(this.scaled(ms));
  }

  async eval(expression) {
    return this.cdp.evaluate(expression);
  }
}

// ----------------------------------------------------------------- encoding
export function encode(frames, outBase, { fps, speed = 1, webm = false, loopFade = 0 }) {
  if (frames.length < 2) throw new Error('Not enough frames captured');
  const dir = `${outBase}-frames`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const list = [];
  let held = 0;
  for (let i = 0; i < frames.length; i += 1) {
    const name = `f-${String(i).padStart(5, '0')}.jpg`;
    writeFileSync(path.join(dir, name), Buffer.from(frames[i].data, 'base64'));
    const next = frames[i + 1];
    // Short tail hold: the encoded length is what the listing cap applies to,
    // and a long hold here pushed clips past 15s.
    let duration = next ? next.t - frames[i].t : 0.3;
    // Guard against a stalled compositor turning one gap into a freeze.
    duration = Math.min(Math.max(duration, 1 / 240), 1.5);
    list.push(`file '${name}'\nduration ${duration.toFixed(4)}`);
    held += duration;
  }
  // The concat demuxer needs the final frame repeated to honour its duration.
  list.push(`file 'f-${String(frames.length - 1).padStart(5, '0')}.jpg'`);
  writeFileSync(path.join(dir, 'list.txt'), `${list.join('\n')}\n`);

  const run = (args) => new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(-800)))));
  });

  const probeDuration = (file) => {
    try {
      return Number(execFileSync('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=duration', '-of', 'csv=p=0', file,
      ], { encoding: 'utf8' }).trim());
    } catch {
      return 0;
    }
  };

  // Seamless loop: drop the head X seconds, then crossfade the tail into those
  // head frames so the output ends on exactly the frame it starts on. X is
  // capped so short clips keep most of their content.
  const loopPass = async (file) => {
    const duration = probeDuration(file);
    if (!(duration > 0)) return;
    const fade = Math.min(loopFade, Math.max(0.1, duration / 6));
    if (duration - 2 * fade < 0.5) return;
    const tmp = `${file}.base.mp4`;
    rmSync(tmp, { force: true });
    renameSync(file, tmp);
    await run([
      '-y', '-i', tmp,
      '-filter_complex',
      `[0:v]split=2[c1][c2];`
      + `[c1]trim=start=${fade.toFixed(3)}:end=${duration.toFixed(3)},setpts=PTS-STARTPTS[main];`
      + `[c2]trim=start=0:end=${fade.toFixed(3)},setpts=PTS-STARTPTS[head];`
      + `[main][head]xfade=transition=fade:duration=${fade.toFixed(3)}:`
      + `offset=${(duration - 2 * fade).toFixed(3)}[v]`,
      '-map', '[v]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file,
    ]);
    rmSync(tmp, { force: true });
  };

  const common = ['-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt')];

  return (async () => {
    await run([
      '-y', ...common, '-vf', `setpts=PTS/${speed},fps=${fps},format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
      '-movflags', '+faststart', `${outBase}.mp4`,
    ]);
    if (loopFade > 0) await loopPass(`${outBase}.mp4`);
    if (webm) {
      if (loopFade > 0) {
        await run([
          '-y', '-i', `${outBase}.mp4`, '-c:v', 'libvpx-vp9',
          '-b:v', '0', '-crf', '34', '-row-mt', '1', `${outBase}.webm`,
        ]);
      } else {
        await run([
          '-y', ...common, '-vf', `setpts=PTS/${speed},fps=${fps}`, '-c:v', 'libvpx-vp9',
          '-b:v', '0', '-crf', '34', '-row-mt', '1', `${outBase}.webm`,
        ]);
      }
    }
    await run([
      '-y', '-ss', '1.5', '-i', `${outBase}.mp4`, '-frames:v', '1', `${outBase}.jpg`,
    ]);
    rmSync(dir, { recursive: true, force: true });
    return { seconds: held };
  })();
}

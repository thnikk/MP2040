# MP2040 Agent Guide

## Build (firmware)
- **Docker only** — no local ARM toolchain
- `python3 docker-build.py -b <Board>` — board from `configs/` dir names (default: `MacroPad`)
- `-c` clean build (wipes `build/` except `build/demo`, which is the demo site, not a firmware artifact), `-s` skip build (reuse existing UF2 for the board), `-v` verbose, `-f` flash to board, `-n` nuke first, `-p <path>` flash mount, `-w` flash a UF2 that boots once into web config mode
- First time (or after Dockerfile changes): `docker build -t gp2040-ce-builder .`
- Output: `build/MP2040_<version>_<sha>_<Board>.uf2`
- Firmware version comes from `git describe --tags` (`v0.1.0`, `v0.1.0+5`) or `dev` when no tag is reachable. `docker-build.py` fetches tags automatically; release builds are versioned by the workflow via the `MP2040_VERSION` env var; the web/mock server is separate (`www/package.json`).

## Build (web configurator, dev only)
- `./web-config.py` — initialize (if needed) and run the web configurator from the repo root. Flags: `-b <Board>` (mock board), `-u <version>` (fake update), `-l <ms>` (fake API latency), `-p <port>`, `--dev-board` (proxy to a real board).
- `cd www && npm install` once, then:
  - `npm run dev` — Vite dev server (http://localhost:3000) with a mock API. It parses `configs/<Board>/BoardConfig.h` and serves `/api/*` + `/board.svg` from `server/app.js`, so no board is needed.
  - `VITE_MP2040_BOARD=<Board> npm run dev` — initial board for the mock (default `MacroPad`; e.g. `2k`, `MegaTouch`). The board can also be switched at runtime from the Settings page's "Development" section (mock mode only), which reloads with the new board config.
  - `VITE_FAKE_UPDATE=<version> npm run dev` — mock reports an old version and shows the welcome page's "Update available" card using `<version>` as the fake latest (e.g. `VITE_FAKE_UPDATE=v9.9.9`); no GitHub access needed.
  - `VITE_FAKE_LATENCY=<ms> npm run dev` — mock delays every `/api/*` response by `<ms>` (e.g. `800`) so the loading state is easy to see.
  - `npm run dev-board` — Vite dev server that proxies `/api` and `/board.svg` to a real board at `VITE_DEV_BASE_URL` (default `http://192.168.7.1`).
- `cd www && npm run build:demo` — builds the public demo (`build/demo/`) deployed to `demo.thnikk.moe` by `.github/workflows/demo.yml` (manual dispatch + stable `v*` tags). It copies `www/`, emits one `boards/<Board>/{options.json,board.svg}` from `server/boardOptions.js`, and adds `demo/demo.js` (a `fetch` shim answering `/api/*` from that JSON, using `server/mockStore.js`), plus `404.html`/`CNAME` and the Open Graph/Twitter link-preview tags. `MP2040_DEMO_BOARD` picks the default board; `?board=<id>` deep-links one (the Layout page injects a board carousel for it), and `MP2040_DEMO_URL` overrides the absolute origin the tags use (default `https://demo.thnikk.moe`). `tools/demo/og.png` is the committed 1200x630 preview card, rendered from `tools/demo/og.html` (command in its header). Everything demo-only lives in `tools/demo/` so `makefsdata.py` never embeds it.
- Demo "Test keys" mode: the demo build injects an `Edit keys | Press keys` switch into the Board section header (`tools/demo/build.mjs`). In Press keys mode, holding a key on the board presses it on the simulated device instead of opening the key editor: the key highlight and the LED simulation (Reactive, Ripple, BPS) follow `boardView.setHeldPins`, which `demo.js` drives directly because the firmware's `/api/getPinState` long-poll stays parked in the demo. It releases on pointer up/blur/tab hide and turns itself off when the Layout page is left. Firmware and the dev mock never inject the toggle.
- 3D board previews: `tools/svg-render/` is a vendored copy of the software renderer (numpy + Pillow) that turns `configs/<Board>/board.svg` into extruded product shots. The committed pair `configs/<Board>/preview-{light,dark}.webp` (800px, transparent, lossless WebP) is used twice: `CMakeLists.txt` passes the active board's pair to `makefsdata.py`, which embeds it as `/board-preview-{light,dark}.webp` for the landing-page hero, and `build.mjs` copies it to `boards/<id>/preview-<theme>.webp` for the demo carousel. Both swap on `html[data-theme]` and fall back to `board.svg`/the hero logo when absent. Regeneration command: `tools/svg-render/README.md`. The renderer and previews are outside `www/`; only the selected board's pair reaches firmware.
- Shared dev modules: `server/boardOptions.js` (fresh-config seed, used by the mock and the demo build), `server/mockStore.js` (stateful option store; no imports/exports so it also runs as a classic script in the demo), `server/mockHtml.js` (`transformDevHtml`, board switcher markup).
- Dev files (`node_modules/`, `server/`, `package.json`, `vite.config.js`) are excluded from the firmware by `tools/makefsdata.py`.

## Listing clips (`tools/capture`)
- `node tools/capture/render.mjs` — renders one MP4 per on-sale board into `build/capture/<Board>.mp4` (+ poster `.jpg`, `--webm` for VP9). Defaults: 1620x1080 (3:2), 30 fps, dark theme, `--cut listing`, `--pace 0.64`, `--jobs 3`. Flags: `--boards MegaTouch,Springboard`, `--theme light`, `--width/--height/--fps`, `--out`, `--pace <factor>` (capture pacing: shortens the recorded wall time, so renders finish sooner), `--speed <factor>` (playback speed applied at encode via `setpts`; does not save capture time), `--cut full|listing` (both show the Fire mode switch; full also shows Rain, which reads poorly on two-LED boards), `--loop` (seamless loop: trims the head and crossfades the tail into it with `xfade`, so the last frame matches the first), `--fit` (per-board auto-fit: scale the page inside the 1620x1080 frame so the footer sits on the bottom edge and the UI fills the height; a body transform is used, not a smaller viewport, so the output resolution is unchanged), `--fit-max <factor>` (cap the auto-fit's scale, implies `--fit`).
- Pacing is the lever to reach: `--pace 0.64` gives ~14s clips in ~17s per board; 3 workers run in parallel on 1360+i/9340+i and finish nine boards in about a minute. Compressed pacing also speeds up the LED beat, so more compression needs a cut, not a faster pace.
- How it works: starts the Vite mock on 1360 (IPv4, `--host 127.0.0.1`) and one headless Chromium on 9340, switches boards through the mock's own `POST /api/board`, then drives the UI with real CDP input events while `Page.startScreencast` records frames; ffmpeg encodes the timed frame list. Register the screencast listener once per session: adding it per recording stacked handlers and doubled the second board's length. `CAP_DEBUG=1` prints capture vs. scene wall time.
- Headless Chromium paints no cursor, so `harness.mjs` injects a pointer + click ripple into the page and animates it in-page (`__capAnimateTo`); never assume a real cursor is visible in a capture.
- Step titles are a page-injected overlay (`cap.card('Key mapping', { at })`, `cap.cardHide()`), so they inherit Nunito. Default `at: 'bottom'` is a full-width lower third (60px regular, semi-transparent black with a backdrop blur) because a floating card at that size covers the Discard/Save row on the taller boards. It is `pointer-events: none` with a z-index above the cursor, so CDP clicks land on the UI underneath while the title still draws over the pointer.
- LED colour changes use a capture-only picker panel (`#cap-picker`, `cap.pickerOpen`/`cap.pickerSwatch`): the app drives a native `<input type=color>`, whose OS dialog headless Chromium never paints. A swatch click writes the app's real input and fires its `input` event, and the panel stops `mousedown` propagation so the app's colour popover does not close. It is a stand-in, not the product's UI.
- The overlay hides `#mock-board-section` and `.nav-reboot`, and rewrites `#footer-version` to the release being recorded (`v1.4.0`, no `+N` or hash). Never hide that element: it occupies the footer's left `flex: 1` slot, and removing it un-centres the theme switch.
- `scenes.mjs` picks beats from what the board reports (`led.ledCount`, `led.ledMode`, `defaultInputMode`), so there is one script rather than one per model: the key modal unmaps the current control then assigns another (keyboard grid vs. gamepad controller graphic; gamepad selection is read from the green stroke, since the labels are `label-btn-<id>`), and the LED beat covers both modes, starting with the board's default: Cycle defaults run the speed drag (up, hold, down low, hold) then a Custom per-key colour; Custom defaults colour a key first, then switch to Cycle for the speed drag. Board SVGs name per-key LEDs `led0`/`ledN` or `led-0`/`led-N`, so match both. Boards with no LED strip (Fightboard-b) get a SOCD-mode beat in Settings instead (macros only run in keyboard mode, so they would be inert on a gamepad board), then return to Layout for the save. Otherwise clips stay on the Layout page. Both runs refuse to start if 1360/9340 is already in use (a leftover run would serve a stale page).

## Codegen (automatic during build)
- Protobuf → C: `compile_proto.cmake` runs nanopb generator on `proto/enums.proto` and `proto/config.proto` (creates `generate_proto` target)
- Web assets → C: `tools/makefsdata.py` (pure Python, no npm) turns `www/` into `lib/httpd/fsdata.c` (creates `generate_fsdata` target)
- Web caching: firmware serves static files immutable (`Cache-Control`, baked by `makefsdata.py`) with `?v=<version+sha>` URLs (rewritten at build time in html/css, via `assetUrl()` for JS-fetched SVGs). `index.html` stays `no-cache`. Keep icons as separate files.

## Architecture
- `configs/<Board>/BoardConfig.h` — per-pin keycodes (`KEYCODE_GPxx`), modifier masks, LED defaults (`LED_PIN`, `LED_FORMAT`, ...), web-config boot pin (`PIN_WEBCONFIG`)
- `headers/` — all headers, parallel structure to `src/`
- `src/mp2040.cpp` — core 0: debounce pins, publish `Storage.keyState`, drive the keyboard/Net driver, run webconfig loop
- `src/mp2040aux.cpp` — core 1: runs `LedController`
- `src/drivers/keyboard/` — HID keyboard driver (direct pin→keycode, NKRO bitmap report)
- `src/drivers/net/` — RNDIS network driver
- `src/configs/webconfig.cpp` — minimal JSON API (`/api/getOptions`, `/api/setOptions`, ...) served over RNDIS when `PIN_WEBCONFIG` is held at boot
- `src/leds/` + `lib/ws2812/` — minimal PIO WS2812 driver
- `lib/` — vendored libs (tinyusb 0.17.0, nanopb, rndis, httpd, FlashPROM, CRC32, ...). tinyusb is a git submodule pinned to `5217cee`.

## Style conventions
- C++: C++17, C: C11, tabs
- No test framework, no linter for firmware

## Key gotchas
- Two build-order dependencies exist: `httpd` depends on `generate_fsdata` (fs.c `#include`s fsdata.c), and `ws2812` depends on `generate_proto` (Neopixel.h uses enums.pb.h). Both are wired in CMake.
- Modifier keys: set the pin's `MODIFIER_GPxx` mask; the keycode can then be 0. The web UI exposes both.
- The keyboard report is a 256-key bitmap (NKRO), not the 6-key boot report.

## Serial (CDC) command interface
- Enabled per-config via `Config.serialConfigEnabled` (web Settings → "Serial control (CDC)"), off by default; requires reboot (USB descriptors are fixed at enumeration).
- When on, the keyboard/MIDI device also exposes a CDC-ACM port. Both drivers share `SerialCommandHandler` (`headers/drivers/shared/serialhelper.h`), called from each driver's `process()`.
- Protocol: **newline-delimited JSON**. Each line is one command object; responses are JSON. Examples: `{"cmd":"help"}`, `{"cmd":"version"}`, `{"cmd":"profile"}`, `{"cmd":"profile","index":1,"persist":true}`, `{"cmd":"led"}`, `{"cmd":"led","mode":3,"speed":60,"brightness":180,"timeout":120}`.
- Profile switch is live by default; `"persist":true` also saves to flash. LED commands always persist + apply live (via `Storage::buildLedPreviewFromConfig` + `publishLedPreview`).
- Resilience: lines that aren't valid JSON or have an unknown `cmd` are dropped without a response (probing software like NZXT CAM can't latch on). Line buffer is 128 bytes; overlong lines are discarded whole.

## Testing
- **Never kill the user's running mock/Vite dev server** (`npm run dev`, usually on port 3000). To test the web server, start a separate instance on port 1357 and clean up only that one; don't kill existing instances.
- Don't build the firmware unless necessary.
- Headless UI checks: start a mock server on 1357, then drive a headless Chromium over CDP. `chromium --headless=new --no-sandbox --disable-gpu --remote-debugging-port=9223 about:blank` (keep it alive), then a tiny Node script using the built-in `WebSocket` (no deps): connect to `http://127.0.0.1:9223/json/list` → `webSocketDebuggerUrl`, send `Page.navigate` to `http://localhost:1357/<route>`, poll `Runtime.evaluate` on a real 400ms timer until the target element exists, and read attributes (e.g. board `svg` `width`/`height`). **Do not use `--dump-dom`/`--virtual-time-budget`** — the configurator long-polls `/api/getPinState`, whose request the mock parks forever, so virtual time never advances and `--dump-dom` hangs. Clean up the 1357 server and the Chromium instance afterwards.
- Kill your own test servers by **port, not process name**: `fuser -k <port>/tcp` (then verify with `ss -ltnp`). **Never `pkill -f "vite --port <port>"`** — the pattern matches the shell running your own command line, which kills the shell mid-command (the tool call hangs and everything you started dies with it). A fresh mock server is `setsid nohup npm run dev -- --port <port> > /tmp/opencode/<name>.log 2>&1 < /dev/null & disown` so it survives the tool call. Note the mock persists config in memory across requests, so restart it (via the port) between test runs that expect a clean slate.

## Web conventions
- Don't inline SVGs, styling, or js.

### Icons
- Icons live in `www/icons/` as single-path SVGs (no explicit `fill`, so black). Served at `/icons/<name>.svg` and embedded into the firmware by `makefsdata.py`.
- To add one: save `<name>.svg` to `www/icons/`, add an `.icon-<name>` rule in `style.css` with both `-webkit-mask-image` and `mask-image` URLs, then use `<span class="icon icon-<name>" aria-hidden="true"></span>` in `index.html`.
- Do **not** use `<img src="/icons/...">`. The `.icon` base class paints the SVG via `mask-image` + `background-color: currentColor`, so the icon inherits its container's text color and works in both themes.
- Icons are invisible without an explicit size: add `width`/`height` in a per-context rule (`.heading-icon`, `.nav-link .icon`, `.theme-btn .icon`, `.led-popover .led-color-btn`, ...) or give the span its own width/height.
- `.logo` and `.macro-step-edit-icon` are the same mask technique and follow the same rules.

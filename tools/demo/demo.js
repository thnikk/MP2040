// Static demo shim (injected by tools/demo/build.mjs — not part of the firmware).
//
// Answers the configurator's same-origin /api/* calls from prebuilt per-board
// JSON, so the real www/ UI runs with no device attached. Response shapes
// mirror the firmware's and the dev mock's (www/server/app.js), and the option
// merge logic is the shared store in www/server/mockStore.js: change all three
// together.
//
// Design notes:
// - Hooks window.fetch rather than api() in app.js, because app.js declares
//   api() as a function declaration: a later script's override would be
//   replaced, and an earlier one wouldn't exist yet.
// - getPinState never resolves, exactly like the mock and a board with no
//   presses: the UI's long-poll stays parked instead of spinning.
// - Saved state lives in localStorage, scoped to board + demo build so a new
//   release starts from fresh defaults.
(function () {
  'use strict';

  var DEMO = window.MP2040_DEMO || {};
  var realFetch = window.fetch.bind(window);
  var BOARD_KEY = 'mp2040.demo.board';
  var OPTIONS_KEY = 'mp2040.demo.options:' + (DEMO.version || 'dev') + ':' + (DEMO.commit || '');

  var indexData = null;
  var indexPromise = null;
  var boardId = null;
  var store = null;
  var storePromise = null;
  var resetting = false;

  // Landing-page hero render: per board in the demo build, and an <img> load
  // cannot go through the fetch shim, so app.js asks for the URL here.
  window.MP2040HeroPreview = function (theme) {
    var id = boardId || DEMO.defaultBoard;
    return '/boards/' + encodeURIComponent(id) + '/preview-' + theme + '.webp';
  };

  // Demo-only page transition. The build's head script adds `demo-loading`
  // before first paint; it is removed once the app has finished loading and, on
  // the Layout page, the carousel is centred. Board switches add it again
  // before a reload so the change fades instead of flashing.
  var appLoaded = false;
  var carouselReady = false;

  function maybeReveal() {
    if (!appLoaded) return;
    if (location.pathname === '/layout' && !carouselReady) return;
    document.documentElement.classList.remove('demo-loading');
  }

  function markAppLoaded() {
    appLoaded = true;
    maybeReveal();
  }

  function carouselIsReady() {
    carouselReady = true;
    var carousel = document.querySelector('.demo-board-carousel');
    if (carousel) carousel.classList.add('is-ready');
    maybeReveal();
  }

  function watchAppLoad() {
    var loading = document.getElementById('loading');
    if (!loading || loading.hidden) {
      markAppLoaded();
      return;
    }
    if (typeof MutationObserver === 'undefined') {
      setTimeout(markAppLoaded, 600);
      return;
    }
    var observer = new MutationObserver(function () {
      if (loading.hidden) {
        observer.disconnect();
        markAppLoaded();
      }
    });
    observer.observe(loading, { attributes: true, attributeFilter: ['hidden'] });
    // Never leave the overlay up if the config never finishes.
    setTimeout(markAppLoaded, 5000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', watchAppLoad, { once: true });
  } else {
    watchAppLoad();
  }

  function prefetchAssets(id) {
    if (!id) return;
    try {
      realFetch('/boards/' + encodeURIComponent(id) + '/options.json').catch(function () {});
      realFetch('/boards/' + encodeURIComponent(id) + '/board.svg').catch(function () {});
      realFetch('/boards/' + encodeURIComponent(id) + '/preview-light.webp').catch(function () {});
      realFetch('/boards/' + encodeURIComponent(id) + '/preview-dark.webp').catch(function () {});
    } catch (e) {
      // Prefetch is an optimisation only.
    }
  }

  function prefetchBoard(id) {
    if (!id || id === boardId) return;
    prefetchAssets(id);
  }

  function beginSwitch() {
    document.documentElement.classList.add('demo-loading');
    // If a beforeunload prompt is cancelled, do not leave the overlay up.
    setTimeout(function () {
      document.documentElement.classList.remove('demo-loading');
    }, 1000);
  }

  function jsonBody(body, status) {
    return new Response(JSON.stringify(body), {
      status: status || 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // localStorage can throw in private modes / when storage is blocked; the demo
  // should still work, just without remembering anything.
  function readStored(key) {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function writeStored(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (e) {
      // Quota exceeded or storage blocked.
    }
  }

  function parseBody(raw) {
    if (typeof raw !== 'string' || raw === '') return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function labelFor(id) {
    var entry = (indexData && indexData.boards || []).filter(function (b) { return b.id === id; })[0];
    return entry ? entry.label : id;
  }

  // ?board=<id> wins so a shared link opens the board it names; then the last
  // board this visitor picked; then the build's default.
  function boardFromUrl() {
    try {
      return new URLSearchParams(location.search).get('board');
    } catch (e) {
      return null;
    }
  }

  function setBoardParam(id) {
    try {
      var url = new URL(location.href);
      url.searchParams.set('board', id);
      history.replaceState(null, '', url);
    } catch (e) {
      // History/location can be unavailable in odd embeds; the board still
      // works for this session.
    }
  }

  function goToBoard(id) {
    if (!id || id === boardId) return;
    var url = new URL(location.href);
    url.searchParams.set('board', id);
    prefetchBoard(id);
    beginSwitch();
    setTimeout(function () {
      location.assign(url.toString());
    }, 180);
  }

  // Horizontal board carousel on the Layout page (injected by the demo
  // build). It replaces a plain select: visitors can see the lineup before
  // choosing, and picking a card reloads with ?board=<id>, which
  // ensureIndex() reads on the way in.
  function initBoardPicker(data) {
    var track = document.getElementById('demo-board-track');
    if (!track || track.dataset.ready) return;
    track.dataset.ready = '1';

    var cards = [];
    var userScrolled = false;
    var pendingArt = 0;
    var scrollAnim = null;
    var reduceMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Three copies of the row: the middle copy holds the real controls, the
    // outer copies are visual buffers that make the loop continuous. When the
    // view crosses either buffer boundary, demo.js jumps back by one copy.
    var setCount = data.boards.length;
    for (var setIndex = 0; setIndex < 3; setIndex++) {
      data.boards.forEach(function (b) {
        var card = document.createElement('button');
        card.type = 'button';
        card.className = 'demo-board-card';
        card.dataset.board = b.id;
        card.setAttribute('aria-label', 'Preview ' + b.label);
        var real = setIndex === 1;
        if (real && b.id === boardId) card.setAttribute('aria-current', 'true');
        if (!real) {
          card.setAttribute('aria-hidden', 'true');
          card.tabIndex = -1;
        }

        var art = document.createElement('span');
        art.className = 'demo-board-art';

        function addArt(src, theme) {
          var img = document.createElement('img');
          img.alt = '';
          img.decoding = 'async';
          if (theme) img.className = 'demo-board-preview ' + theme;
          // Listen before setting src: a cached image can fire load immediately.
          pendingArt++;
          img.addEventListener('load', artSettled);
          img.addEventListener('error', artSettled);
          img.src = src;
          art.appendChild(img);
        }

        // The renderer emits a light and a dark product shot; the CSS shows the
        // one matching the app's data-theme. Boards without renders use the SVG.
        if (b.preview && b.preview.light && b.preview.dark) {
          addArt(b.preview.light, 'light');
          addArt(b.preview.dark, 'dark');
        } else {
          addArt('/boards/' + encodeURIComponent(b.id) + '/board.svg', '');
        }

        card.appendChild(art);
        var indicator = document.createElement('span');
        indicator.className = 'demo-board-indicator';
        indicator.setAttribute('aria-hidden', 'true');
        card.appendChild(indicator);
        card.addEventListener('click', function () { goToBoard(b.id); });
        card.addEventListener('pointerenter', function () { prefetchBoard(b.id); });
        card.addEventListener('focus', function () { prefetchBoard(b.id); });
        track.appendChild(card);
        cards.push(card);
      });
    }

    var prev = document.getElementById('demo-board-prev');
    var next = document.getElementById('demo-board-next');
    var centered = false;

    // Three copies of the row: keep the view inside the middle copy, where
    // the real (non-clone) buttons are. The copies are identical, so jumping
    // by one copy's width at the boundary is invisible.
    var loopWidth = 0;
    var boundaryLeft = 0;
    var boundaryRight = 0;

    function measureLoop() {
      if (cards.length < setCount * 3) return;
      var aLast = cards[setCount - 1];
      var bFirst = cards[setCount];
      var bLast = cards[setCount * 2 - 1];
      var cFirst = cards[setCount * 2];
      loopWidth = bFirst.offsetLeft - cards[0].offsetLeft;
      boundaryLeft = (aLast.offsetLeft + aLast.offsetWidth + bFirst.offsetLeft) / 2;
      boundaryRight = (bLast.offsetLeft + bLast.offsetWidth + cFirst.offsetLeft) / 2;
    }

    function normalizeLoop() {
      if (!loopWidth) return;
      var center = track.scrollLeft + track.clientWidth / 2;
      var guard = 0;
      while (center > boundaryRight && guard++ < 4) {
        track.scrollLeft -= loopWidth;
        center -= loopWidth;
      }
      while (center < boundaryLeft && guard++ < 8) {
        track.scrollLeft += loopWidth;
        center += loopWidth;
      }
    }

    // Called once per artwork image. Only centre after the whole row has
    // settled, so a burst of loads cannot make the carousel jump repeatedly.
    function artSettled() {
      pendingArt = Math.max(0, pendingArt - 1);
      if (pendingArt === 0) {
        measureLoop();
        if (!userScrolled) layout(true);
      }
    }

    function cancelScrollAnim() {
      if (scrollAnim !== null) {
        cancelAnimationFrame(scrollAnim);
        scrollAnim = null;
      }
    }

    // Explicit rAF scrolling instead of scrollBy({ behavior: 'smooth' }):
    // native smooth scrolling plus the old snap points stuttered, and this
    // also lets us cancel cleanly as soon as the visitor takes over.
    function animateScrollTo(target) {
      cancelScrollAnim();
      var start = track.scrollLeft;
      var max = track.scrollWidth - track.clientWidth;
      target = Math.max(0, Math.min(target, max));
      var delta = target - start;
      if (reduceMotion || Math.abs(delta) < 1) {
        track.scrollLeft = target;
        normalizeLoop();
        return;
      }
      var duration = Math.min(480, Math.max(260, Math.abs(delta) * 0.35));
      var started = null;
      function frame(now) {
        if (started === null) started = now;
        var t = Math.min(1, (now - started) / duration);
        var eased = 1 - Math.pow(1 - t, 3);
        track.scrollLeft = start + delta * eased;
        if (t < 1) {
          scrollAnim = requestAnimationFrame(frame);
        } else {
          scrollAnim = null;
          track.scrollLeft = target;
          normalizeLoop();
        }
      }
      scrollAnim = requestAnimationFrame(frame);
    }

    // The Layout page is hidden while the config loads, so the track has no
    // width yet; centre the current board once it is actually laid out. This is
    // always instant: only the arrows animate, so a board-switch reload never
    // shows the row rolling into place.
    function layout(force) {
      if (!track.clientWidth) return;
      if (!centered || force) {
        centered = true;
        var active = track.querySelector('[aria-current="true"]');
        if (active) {
          var target = active.offsetLeft - (track.clientWidth - active.offsetWidth) / 2;
          track.scrollLeft = Math.max(0, target);
          if (pendingArt === 0) carouselIsReady();
        }
      }
    }

    // Move to the neighbouring card, not a fixed fraction of the viewport.
    function step(dir) {
      var current = track.scrollLeft + track.clientWidth / 2;
      var targetCenter = null;
      if (dir > 0) {
        for (var i = 0; i < cards.length; i++) {
          var c = cards[i].offsetLeft + cards[i].offsetWidth / 2;
          if (c > current + 2) { targetCenter = c; break; }
        }
      } else {
        for (var j = cards.length - 1; j >= 0; j--) {
          var p = cards[j].offsetLeft + cards[j].offsetWidth / 2;
          if (p < current - 2) { targetCenter = p; break; }
        }
      }
      if (targetCenter === null) return;
      animateScrollTo(targetCenter - track.clientWidth / 2);
    }

    function markUserScroll() {
      userScrolled = true;
      cancelScrollAnim();
    }
    track.addEventListener('wheel', function (event) {
      // A vertical wheel should scroll the page, not take over the row.
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) markUserScroll();
    }, { passive: true });
    track.addEventListener('touchstart', markUserScroll, { passive: true });
    track.addEventListener('pointerdown', markUserScroll, { passive: true });

    if (prev) {
      prev.addEventListener('click', function () {
        userScrolled = true;
        step(-1);
      });
    }
    if (next) {
      next.addEventListener('click', function () {
        userScrolled = true;
        step(1);
      });
    }
    track.addEventListener('scroll', function () {
      if (scrollAnim === null) normalizeLoop();
    }, { passive: true });
    window.addEventListener('resize', function () {
      measureLoop();
      if (!userScrolled) layout(true);
      else normalizeLoop();
    });
    layout();
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(function () {
        measureLoop();
        if (!centered) layout();
        else normalizeLoop();
      }).observe(track);
    }
  }

  function ensureIndex() {
    if (!indexPromise) {
      indexPromise = Promise.resolve()
        .then(function () { return realFetch('/boards/index.json'); })
        .then(function (res) {
          if (!res.ok) throw new Error('demo: /boards/index.json is missing');
          return res.json();
        })
        .then(function (data) {
          indexData = data;
          var known = function (id) {
            return data.boards.some(function (b) { return b.id === id; });
          };
          var saved = readStored(BOARD_KEY);
          var fromUrl = boardFromUrl();
          var wanted = known(fromUrl) ? fromUrl
            : known(saved) ? saved
              : DEMO.defaultBoard;
          boardId = known(wanted) ? wanted : data.default;
          // Remember the resolved board so a later visit without ?board keeps it.
          writeStored(BOARD_KEY, boardId);
          if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function () {
              initBoardPicker(data);
            }, { once: true });
          } else {
            initBoardPicker(data);
          }
          return data;
        })
        .catch(function (err) {
          // Let the UI show its normal load error instead of hanging forever.
          indexPromise = null;
          throw err;
        });
    }
    return indexPromise;
  }

  function persist() {
    writeStored(OPTIONS_KEY + ':' + boardId, JSON.stringify(store.getOptions()));
  }

  // Shared in-flight promise: concurrent callers (e.g. getOptions racing a
  // save) must not seed two stores.
  function ensureStore() {
    if (!storePromise) storePromise = loadStore();
    return storePromise;
  }

  async function loadStore() {
    await ensureIndex();
    var res = await realFetch('/boards/' + encodeURIComponent(boardId) + '/options.json');
    if (!res.ok) {
      storePromise = null;
      throw new Error('demo: missing options for board ' + boardId);
    }
    store = window.MP2040MockStore.createStore(await res.json());
    try {
      var saved = readStored(OPTIONS_KEY + ':' + boardId);
      if (saved) store.load(JSON.parse(saved));
    } catch (e) {
      // Corrupt or stale session: fall back to the board defaults.
    }
    return store;
  }

  async function boardSvg() {
    await ensureIndex();
    var res = await realFetch('/boards/' + encodeURIComponent(boardId) + '/board.svg');
    return res.ok ? res : new Response('not found', { status: 404 });
  }

  // Landing-page hero renders, served from the same committed pair the
  // firmware embeds (configs/<Board>/preview-*.webp).
  async function boardPreview(theme) {
    await ensureIndex();
    var res = await realFetch('/boards/' + encodeURIComponent(boardId) +
      '/preview-' + theme + '.webp');
    return res.ok ? res : new Response('not found', { status: 404 });
  }

  async function handleApi(route, init) {
    var method = (init.method || 'GET').toUpperCase();
    var body = parseBody(init.body);

    switch (route) {
      case '/api/getOptions':
        return jsonBody((await ensureStore()).getOptions());

      case '/api/setOptions': {
        var saved = (await ensureStore()).setOptions(body || {});
        persist();
        return jsonBody(saved);
      }

      case '/api/setLedPreview': {
        var preview = (await ensureStore()).setLedPreview((body && body.led) || {});
        persist();
        return jsonBody(preview);
      }

      case '/api/getPinState':
        // No switches to read: park the long-poll like the firmware does
        // between input changes. The UI re-requests on its own.
        return new Promise(function () {});

      case '/api/getFirmwareVersion':
        await ensureIndex();
        return jsonBody({
          firmwareVersion: DEMO.version || 'dev',
          gitCommit: DEMO.commit || '',
          boardLabel: labelFor(boardId),
          buildYear: String(new Date().getFullYear()),
          // Tells the UI this is not a board: hides the update card and shows
          // the board switcher.
          mock: true,
          // Selects the demo-facing hero/footer copy in app.js.
          demo: true,
        });

      case '/api/boards':
        return jsonBody((await ensureIndex()).boards);

      case '/api/board': {
        var data = await ensureIndex();
        if (method === 'POST') {
          var id = body && body.board;
          if (!data.boards.some(function (b) { return b.id === id; })) {
            return jsonBody({ error: 'Unknown board ' + id }, 404);
          }
          prefetchAssets(id);
          boardId = id;
          // Reseed from the new board on the next request (the UI reloads
          // right after this). Keep the URL shareable too.
          store = null;
          storePromise = null;
          writeStored(BOARD_KEY, id);
          setBoardParam(id);
          beginSwitch();
          // Let the overlay finish fading in before the app reloads.
          await new Promise(function (resolve) { setTimeout(resolve, 180); });
        }
        return jsonBody({ board: boardId, boardConfigLabel: labelFor(boardId) });
      }

      case '/api/resetSettings': {
        (await ensureStore()).reset();
        persist();
        // The board reboots after a reset; mimic that so the UI doesn't keep
        // showing the old values. The toast has already been shown by then.
        resetting = true;
        setTimeout(function () { location.reload(); }, 1200);
        return jsonBody({ success: true });
      }

      case '/api/reboot':
        // Nothing to reboot. The nav button is hidden by demo.css; answering
        // anyway keeps any future caller from hitting a 404.
        return jsonBody({ success: true });

      default:
        return jsonBody({ error: 'Not found' }, 404);
    }
  }

  // ---- test keys (demo only) -------------------------------------------
  //
  // The Board header's Edit keys / Press keys switch chooses what a click on
  // the board does. In Press keys mode, holding a key presses it on the
  // simulated device instead of opening the key editor. Everything downstream
  // already waits for this: the key highlight and the LED simulation
  // (Reactive, Ripple, BPS) read boardView.setHeldPins, which a real board
  // feeds from /api/getPinState. That long-poll stays parked in the demo, so
  // nothing overwrites what is set here.
  var testKeys = false;
  var testHeld = [];
  var boardHintSaved = null;

  // boardView is a top-level `let` in state.js: not a window property, and
  // absent until the app has loaded.
  function currentBoardView() {
    try {
      return boardView;
    } catch (e) {
      return null;
    }
  }

  // The pin under a DOM node, using the same id -> pin map the board uses.
  function pinAt(node) {
    var view = currentBoardView();
    if (!view || !view.pinElements || !node) return null;
    for (var i = 0; i < view.pinElements.length; i++) {
      var entry = view.pinElements[i];
      var el = document.getElementById(entry.id);
      if (el && el.contains(node)) return entry.pinNumber;
    }
    return null;
  }

  function applyTestHeld() {
    var view = currentBoardView();
    if (view) view.setHeldPins(testHeld);
  }

  function releaseTestKeys() {
    if (!testHeld.length) return;
    testHeld = [];
    applyTestHeld();
  }

  function setTestKeys(on) {
    testKeys = !!on;
    var buttons = document.querySelectorAll('#demo-keys-switch .demo-keys-btn');
    for (var i = 0; i < buttons.length; i++) {
      var active = (buttons[i].getAttribute('data-keys-mode') === 'press') === testKeys;
      buttons[i].classList.toggle('active', active);
      buttons[i].setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    var hint = document.getElementById('board-hint');
    if (hint) {
      if (testKeys) {
        if (boardHintSaved === null) boardHintSaved = hint.textContent;
        hint.textContent = 'Click and hold a key to press it. Release to let go.';
      } else if (boardHintSaved !== null) {
        hint.textContent = boardHintSaved;
        boardHintSaved = null;
      }
    }
    if (!testKeys) releaseTestKeys();
  }

  function initTestKeys() {
    var buttons = document.querySelectorAll('#demo-keys-switch .demo-keys-btn');
    if (!buttons.length) return; // firmware and the dev mock have no switch
    var panel = document.getElementById('board-panel');

    for (var b = 0; b < buttons.length; b++) {
      buttons[b].addEventListener('click', function (event) {
        setTestKeys(event.currentTarget.getAttribute('data-keys-mode') === 'press');
      });
    }

    if (panel) {
      // Capture phase: the board's own click handler (which opens the key
      // modal) must not see a press made in test mode.
      panel.addEventListener('pointerdown', function (event) {
        if (!testKeys || event.button !== 0) return;
        var pin = pinAt(event.target);
        if (pin === null) return;
        event.preventDefault();
        event.stopPropagation();
        if (testHeld.indexOf(pin) < 0) {
          testHeld = testHeld.concat(pin);
          applyTestHeld();
        }
      }, true);
      panel.addEventListener('click', function (event) {
        if (!testKeys || pinAt(event.target) === null) return;
        event.preventDefault();
        event.stopPropagation();
      }, true);
    }

    // Release on mouse/touch up anywhere, and never leave a key stuck.
    window.addEventListener('pointerup', releaseTestKeys);
    window.addEventListener('pointercancel', releaseTestKeys);
    window.addEventListener('blur', releaseTestKeys);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) releaseTestKeys();
    });

    // Leaving the Layout page turns testing off, so clicks edit again.
    var page = document.getElementById('page-layout');
    if (page && typeof MutationObserver !== 'undefined') {
      new MutationObserver(function () {
        if (page.hidden && testKeys) setTestKeys(false);
      }).observe(page, { attributes: true, attributeFilter: ['hidden'] });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initTestKeys, { once: true });
  } else {
    initTestKeys();
  }

  // The reset reload is intentional: suppress the UI's unsaved-changes prompt
  // for it (capture phase so app.js's bubble-phase listener never runs).
  window.addEventListener('beforeunload', function (event) {
    if (resetting) event.stopImmediatePropagation();
  }, true);

  window.fetch = function (input, init) {
    var url;
    try {
      url = new URL(typeof input === 'string' ? input : input.url, location.href);
    } catch (e) {
      return realFetch(input, init);
    }
    if (url.origin !== location.origin) return realFetch(input, init);

    var route = url.pathname;
    if (route === '/board.svg') return boardSvg();
    var preview = /^\/board-preview-(light|dark)\.webp$/.exec(route);
    if (preview) return boardPreview(preview[1]);
    if (route.indexOf('/api/') !== 0) return realFetch(input, init);
    return handleApi(route, init || {});
  };
})();

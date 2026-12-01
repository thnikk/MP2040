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
          var saved = readStored(BOARD_KEY);
          var known = data.boards.some(function (b) { return b.id === saved; });
          var wanted = known ? saved : DEMO.defaultBoard;
          boardId = data.boards.some(function (b) { return b.id === wanted; })
            ? wanted
            : data.default;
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
          boardId = id;
          // Reseed from the new board on the next request (the UI reloads
          // right after this).
          store = null;
          storePromise = null;
          writeStored(BOARD_KEY, id);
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
    if (route.indexOf('/api/') !== 0) return realFetch(input, init);
    return handleApi(route, init || {});
  };
})();

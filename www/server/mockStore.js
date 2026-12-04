// Stateful option store for the mock API and the static demo.
//
// This file deliberately has no imports or exports: server/app.js imports it
// for its side effect (Node), while the static demo build (tools/demo/build.mjs)
// ships it as a classic <script> in the browser. Both read the factory from
// globalThis.MP2040MockStore.
//
// The merge rules mirror the firmware's setOptions (src/configs/webconfig.cpp)
// closely enough that the configurator behaves the same against a board, the
// dev mock and the public demo: per-profile fields land in the edited profile,
// global fields land on the top-level config, and the active profile is
// mirrored back into the working copy the UI renders from.
(function (g) {
  'use strict';

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  // `seed` is a fresh options tree (see boardOptions.js). The store keeps a
  // pristine copy so reset() restores the board's defaults, not the last save.
  function createStore(seed) {
    const initial = clone(seed);
    let current = clone(seed);

    // Board-fixed display fields: clients may send them, but they describe
    // hardware/wiring and never change (same rule as the mock API).
    const fixed = {
      colorKeypad: !!initial.display?.colorKeypad,
      hasDisplay: initial.display?.hasDisplay ?? false,
      enabled: initial.display?.enabled ?? false,
      buttonLayout: initial.display?.buttonLayout ?? 5,
      orientation: initial.display?.orientation ?? 0,
      splashMode: initial.display?.splashMode ?? 0,
    };

    // A missing profile slot starts as a copy of the base profile (the firmware
    // copies profiles[0] into gaps the same way).
    function slot(index) {
      if (!current.profiles[index]) current.profiles[index] = clone(current.profiles[0] || {});
      return current.profiles[index];
    }

    function setOptions(body = {}) {
      // Which profile is being edited? Defaults to the active profile.
      let profileIndex = Number.isInteger(body.profileIndex)
        ? body.profileIndex
        : current.activeProfile;
      if (!Number.isInteger(profileIndex) || profileIndex < 0 || profileIndex > 3)
        profileIndex = 0;
      const profile = slot(profileIndex);

      if (Array.isArray(body.keycodes)) profile.keycodes = body.keycodes;
      if (Array.isArray(body.modifierMasks)) profile.modifierMasks = body.modifierMasks;
      if (Array.isArray(body.midiNotes)) profile.midiNotes = body.midiNotes;
      if (Array.isArray(body.midiVelocities)) profile.midiVelocities = body.midiVelocities;
      if (fixed.colorKeypad && Array.isArray(body.iconIds)) profile.iconIds = body.iconIds;
      // Gamepad control masks and macro triggers are per-profile, like the
      // firmware. The top-level copies mirror the active profile below.
      if (Array.isArray(body.gamepadMasks)) profile.gamepadMasks = body.gamepadMasks;
      if (Array.isArray(body.macroIndices)) profile.macroIndices = body.macroIndices;
      // Macro definitions are global (shared across profiles).
      if (Array.isArray(body.macros)) current.macros = body.macros;
      // Global configurable hotkeys (shared across profiles), like the firmware.
      if (Array.isArray(body.hotkeys)) current.hotkeys = body.hotkeys;
      // Global configurable boot keys (shared across profiles), like the firmware.
      if (Array.isArray(body.bootKeys)) current.bootKeys = body.bootKeys;
      if (body.midi) profile.midi = { ...profile.midi, ...body.midi };
      if (body.led) {
        // ledTimeout / statusLedEnabled / statusLedBrightnessMinimum /
        // statusLedBrightnessMaximum are global (non-profile) LED options, like
        // the firmware.
        const { ledTimeout, statusLedEnabled, statusLedBrightnessMinimum, statusLedBrightnessMaximum, ...profileLed } = body.led;
        profile.led = { ...profile.led, ...profileLed };
        if (ledTimeout !== undefined) {
          current.led.ledTimeout = Math.max(0, Math.min(600, Number(ledTimeout) || 0));
        }
        if (statusLedEnabled !== undefined) {
          current.led.statusLedEnabled = statusLedEnabled ? 1 : 0;
        }
        if (statusLedBrightnessMinimum !== undefined) {
          current.led.statusLedBrightnessMinimum = Math.max(0, Math.min(255, Number(statusLedBrightnessMinimum) || 0));
        }
        if (statusLedBrightnessMaximum !== undefined) {
          current.led.statusLedBrightnessMaximum = Math.max(0, Math.min(255, Number(statusLedBrightnessMaximum) || 0));
        }
      }
      if (body.defaultInputMode !== undefined) current.defaultInputMode = body.defaultInputMode;
      if (typeof body.serialConfigEnabled === 'boolean') current.serialConfigEnabled = body.serialConfigEnabled;
      if (body.gamepad !== undefined) {
        if (Number.isInteger(body.gamepad.socdMode)) current.gamepad.socdMode = Math.max(0, Math.min(4, body.gamepad.socdMode));
        if (Number.isInteger(body.gamepad.dpadMode)) current.gamepad.dpadMode = Math.max(0, Math.min(2, body.gamepad.dpadMode));
        if (typeof body.gamepad.useNintendoLayout === 'boolean') current.gamepad.useNintendoLayout = body.gamepad.useNintendoLayout;
      }
      if (body.ring !== undefined) {
        current.ring = { ...current.ring, ...body.ring };
      }
      if (body.display !== undefined) {
        current.display = { ...current.display, ...body.display };
        // Never let the client override the physical wiring indicator or the
        // board-fixed fields (enabled/buttonLayout/orientation/splashMode).
        current.display.hasDisplay = fixed.hasDisplay;
        current.display.enabled = fixed.enabled;
        current.display.buttonLayout = fixed.buttonLayout;
        current.display.orientation = fixed.orientation;
        current.display.splashMode = fixed.splashMode;
      }
      if (Number.isInteger(body.debounceInterval)) {
        current.debounceInterval = Math.max(0, Math.min(100, Number(body.debounceInterval) || 0));
      }
      if (Number.isInteger(body.touchMargin)) {
        current.touchMargin = Math.max(0, Math.min(100, Number(body.touchMargin) || 0));
      }
      if (Number.isInteger(body.touchRelease)) {
        current.touchRelease = Math.max(0, Math.min(100, Number(body.touchRelease) || 0));
      }
      if (Number.isInteger(body.activeProfile)) {
        current.activeProfile = Math.min(3, Math.max(0, body.activeProfile));
      }
      current.profiles[profileIndex] = profile;

      // Refresh the top-level working copy to mirror the active profile.
      const active = slot(current.activeProfile);
      current.keycodes = active.keycodes;
      current.modifierMasks = active.modifierMasks;
      current.gamepadMasks = active.gamepadMasks;
      current.macroIndices = active.macroIndices;
      current.midiNotes = active.midiNotes;
      current.midiVelocities = active.midiVelocities;
      current.midi = { ...current.midi, ...active.midi };
      current.iconIds = active.iconIds || [];
      current.led = { ...current.led, ...active.led };

      return current;
    }

    // Live LED preview: a shallow merge into the global LED options. Not saved.
    function setLedPreview(led = {}) {
      current.led = { ...current.led, ...led };
      return current;
    }

    // Replace the whole tree (demo only: restoring a persisted session).
    function load(options) {
      current = options;
      return current;
    }

    function reset() {
      current = clone(initial);
      return current;
    }

    return {
      getOptions: () => current,
      setOptions,
      setLedPreview,
      load,
      reset,
    };
  }

  g.MP2040MockStore = { createStore };
})(typeof globalThis !== 'undefined' ? globalThis : window);

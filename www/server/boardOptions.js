// Board-derived configurator options.
//
// buildOptions(board) is the fresh-config seed served by GET /api/getOptions:
// one options tree per board, mirroring what the firmware seeds on first boot.
// It lives here instead of server/app.js so the static demo build
// (tools/demo/build.mjs) can generate one options.json per board without
// pulling in Express.

// Number of keys the board can report (rows*cols for matrix boards, all
// bank-0 GPIOs for direct boards).
function keyCountFor(board) {
  return Math.max(board?.keyCount ?? 0, 1);
}

// Build a profile object. `src` provides the starting arrays/scalars (e.g. the
// base options) so alternates default to a copy of the base.
function makeProfile(board, src = {}) {
  const keyCount = keyCountFor(board);
  const keycodes = [];
  const modifierMasks = [];
  for (let i = 0; i < keyCount; i++) {
    keycodes.push(src.keycodes?.[i] ?? 0);
    modifierMasks.push(src.modifierMasks?.[i] ?? 0);
  }
  return {
    keycodes,
    modifierMasks,
    // Per-profile gamepad control masks and macro triggers, seeded from the
    // board defaults / base options.
    gamepadMasks: Array.isArray(src.gamepadMasks)
      ? src.gamepadMasks.slice()
      : new Array(keyCount).fill(0),
    macroIndices: Array.isArray(src.macroIndices)
      ? src.macroIndices.slice()
      : new Array(keyCount).fill(0),
    midiNotes: Array.isArray(src.midiNotes) ? src.midiNotes.slice() : new Array(keyCount).fill(0),
    midiVelocities: Array.isArray(src.midiVelocities) ? src.midiVelocities.slice() : new Array(keyCount).fill(0),
    iconIds: Array.isArray(src.iconIds)
      ? src.iconIds.slice()
      : (board?.display?.colorKeypad ? new Array(keyCount).fill(0) : []),
    midi: {
      channel: src.midi?.channel ?? 0,
      velocity: src.midi?.velocity ?? 127,
    },
    led: {
      ledMode: src.led?.ledMode ?? 0,
      ledSpeed: src.led?.ledSpeed ?? 50,
      ledSpeeds: Array.isArray(src.led?.ledSpeeds)
        ? src.led.ledSpeeds.slice()
        : Array(7).fill(src.led?.ledSpeed ?? 50),
      brightnessMaximum: src.led?.brightnessMaximum ?? 255,
      brightnessByMode: Array.isArray(src.led?.brightnessByMode) && src.led.brightnessByMode.length >= 7
        ? src.led.brightnessByMode.slice()
        : Array(7).fill(src.led?.brightnessMaximum ?? 255),
      colorNormal: src.led?.colorNormal ?? 0x00ff00,
      colorPressed: src.led?.colorPressed ?? 0xffffff,
      colorNormalByMode: Array.isArray(src.led?.colorNormalByMode)
        ? src.led.colorNormalByMode.slice()
        : Array(7).fill(src.led?.colorNormal ?? 0x00ff00),
      colorPressedByMode: Array.isArray(src.led?.colorPressedByMode)
        ? src.led.colorPressedByMode.slice()
        : Array(7).fill(src.led?.colorPressed ?? 0xffffff),
      ledNormalColors: Array.isArray(src.led?.ledNormalColors) ? src.led.ledNormalColors.slice() : [],
      ledPressedColors: Array.isArray(src.led?.ledPressedColors) ? src.led.ledPressedColors.slice() : [],
    },
  };
}

export function buildOptions(board) {
  const keyCount = keyCountFor(board);
  const keycodes = [];
  const modifierMasks = [];
  const pinLedIndices = [];
  const macroIndices = [];
  const gamepadMasks = [];
  for (let i = 0; i < keyCount; i++) {
    keycodes.push(board?.keycodes?.[i] ?? 0);
    modifierMasks.push(board?.modifierMasks?.[i] ?? 0);
    pinLedIndices.push(board?.pinLedIndices?.[i] ?? -1);
    macroIndices.push(0);
    // Board default gamepad mapping (from GAMEPAD_GPxx / GAMEPAD_IDXxx).
    gamepadMasks.push(board?.gamepadMasks?.[i] ?? 0);
  }
  const base = {
    keycodes,
    modifierMasks,
    midiNotes: new Array(keyCount).fill(0),
    midiVelocities: new Array(keyCount).fill(0),
    ...(board?.display?.colorKeypad ? { iconIds: new Array(keyCount).fill(0) } : {}),
    // Global macros: per-key triggers + the M1-M8 definitions.
    macroIndices,
    macros: Array.from({ length: 8 }, () => ({ steps: [] })),
    // Configurable hotkeys: board-defined defaults (HOTKEY_0X_*), mirroring the
    // firmware's fresh-config seed. The user's saved set is stored on setOptions.
    hotkeys: board?.hotkeys ?? [],
    // Configurable boot keys: board-defined defaults (BOOT_KEY_0X_*), mirroring
    // the firmware's fresh-config seed.
    bootKeys: board?.bootKeys ?? [],
    mappablePins: board?.mappablePins ?? [],
    gamepadMasks,
    defaultInputMode: board?.defaultInputMode ?? 1,
    debounceInterval: 5,
    touchMargin: 15,
    touchRelease: 15,
    touch: {
      hasTouchPads: !!board?.hasTouchPads,
    },
    serialConfigEnabled: false,
    midi: {
      channel: 0,
      velocity: 127,
    },
    gamepad: {
      socdMode: 0,
      dpadMode: 0,
      useNintendoLayout: false,
    },
    ring: {
      ringStickTarget: 1,
      ringKeyboardMode: 2,
      ringScrollAxis: 0,
      ringMidiBehavior: 1,
    },
    led: {
      dataPin: board?.led?.dataPin ?? -1,
      ledFormat: board?.led?.ledFormat ?? 0,
      ledsPerKey: board?.led?.ledsPerKey ?? 1,
      ledCount: board?.led?.ledCount ?? 0,
      ledMode: board?.led?.ledMode ?? 0,
      ledSpeed: board?.led?.ledSpeed ?? 50,
      ledSpeeds: Array.isArray(board?.led?.ledSpeeds)
        ? board.led.ledSpeeds.slice()
        : Array(7).fill(board?.led?.ledSpeed ?? 50),
      ledTimeout: board?.led?.ledTimeout ?? 0,
      hasStatusLed: board?.led?.hasStatusLed ?? false,
      statusLedEnabled: board?.led?.statusLedEnabled ?? 1,
      statusLedBrightnessMinimum: board?.led?.statusLedBrightnessMinimum ?? 10,
      statusLedBrightnessMaximum: board?.led?.statusLedBrightnessMaximum ?? 255,
      brightnessMaximum: board?.led?.brightnessMaximum ?? 255,
      brightnessByMode: Array.isArray(board?.led?.brightnessByMode) && board.led.brightnessByMode.length >= 7
        ? board.led.brightnessByMode.slice()
        : Array(7).fill(board?.led?.brightnessMaximum ?? 255),
      colorNormal: board?.led?.colorNormal ?? 0x00ff00,
      colorPressed: board?.led?.colorPressed ?? 0xffffff,
      colorNormalByMode: Array.isArray(board?.led?.colorNormalByMode)
        ? board.led.colorNormalByMode.slice()
        : Array(7).fill(board?.led?.colorNormal ?? 0x00ff00),
      colorPressedByMode: Array.isArray(board?.led?.colorPressedByMode)
        ? board.led.colorPressedByMode.slice()
        : Array(7).fill(board?.led?.colorPressed ?? 0xffffff),
      // Per-key Custom-mode colors (0 = use the mode's colors), from the board
      // config when defined.
      ledNormalColors: Array.isArray(board?.led?.ledNormalColors)
        ? board.led.ledNormalColors.slice()
        : [],
      ledPressedColors: Array.isArray(board?.led?.ledPressedColors)
        ? board.led.ledPressedColors.slice()
        : [],
      pinLedIndices,
    },
    display: {
      enabled: board?.display?.enabled ?? false,
      hasDisplay: board?.display?.hasDisplay ?? false,
      colorKeypad: !!board?.display?.colorKeypad,
      size: board?.display?.size ?? 3,
      flip: board?.display?.flip ?? 0,
      invert: board?.display?.invert ?? false,
      buttonLayout: board?.display?.buttonLayout ?? 5,
      orientation: board?.display?.orientation ?? 0,
      startX: board?.display?.startX ?? 0,
      startY: board?.display?.startY ?? 0,
      buttonRadius: board?.display?.buttonRadius ?? 8,
      buttonPadding: board?.display?.buttonPadding ?? 0,
      splashMode: board?.display?.splashMode ?? 0,
      splashDuration: board?.display?.splashDuration ?? 3, // seconds
      displaySaverTimeout: board?.display?.displaySaverTimeout ?? 0, // seconds
      displaySaverMode: board?.display?.displaySaverMode ?? 5,
      inputHistoryEnabled: board?.display?.inputHistoryEnabled ?? true,
      inputHistoryTimeout: board?.display?.inputHistoryTimeout ?? 3,
      menuUpPin: board?.display?.menuUpPin ?? -1,
      menuDownPin: board?.display?.menuDownPin ?? -1,
      menuLeftPin: board?.display?.menuLeftPin ?? -1,
      menuRightPin: board?.display?.menuRightPin ?? -1,
      menuSelectPin: board?.display?.menuSelectPin ?? -1,
      menuBackPin: board?.display?.menuBackPin ?? -1,
    },
    webConfigPin: board?.webConfigPin ?? -1,
    // USB host port presence, mirroring the firmware's hasUsbHostPort.
    hasUsbHostPort: !!board?.hasUsbHostPort,
    // Board-fixed USB boot loader pin, shown for reference in the Boot Keys
    // section. Not user-editable.
    bootPin: board?.bootPin ?? -1,
    matrix: {
      enabled: !!board?.matrix?.enabled,
      rows: board?.matrix?.rows ?? 0,
      cols: board?.matrix?.cols ?? 0,
      rowPins: board?.matrix?.rowPins ?? [],
      colPins: board?.matrix?.colPins ?? [],
      activeHigh: !!board?.matrix?.activeHigh,
    },
  };
  return {
    ...base,
    activeProfile: 0,
    profiles: [0, 1, 2, 3].map(() => makeProfile(board, base)),
  };
}

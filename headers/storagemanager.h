#ifndef STORAGE_H_
#define STORAGE_H_

#include <stdint.h>
#include "FlashPROM.h"
#include "hardware/gpio.h"

#include "enums.h"
#include "helper.h"
#include "types.h"
#include "keymask.h"

#include "config.pb.h"

#define SI Storage::getInstance()

// Maximum number of configurable hotkeys (Config.hotkeys).
#define MAX_HOTKEYS 16
// Maximum number of keys that can trigger one hotkey (HotkeyEntry.keys).
#define MAX_HOTKEY_KEYS 8
// Maximum number of configurable boot keys (Config.bootKeys).
#define MAX_BOOT_KEYS 8

// Sentinel for LedPreview.statusLedEnabled: "leave the status LED untouched".
// Used by previews that don't carry the toggle (e.g. the boot-window cue) so
// applying them doesn't turn the mode indicator off.
#define LED_PREVIEW_STATUS_UNSET 0xFFFFFFFF
// Sentinel for LedPreview.statusLedBrightnessMinimum: "leave the minimum
// untouched". Used by previews that don't carry the value.
#define LED_PREVIEW_MIN_UNSET 0xFFFFFFFF
// Sentinel for LedPreview.statusLedBrightnessMaximum: "leave the maximum
// untouched". Used by previews that don't carry the value.
#define LED_PREVIEW_MAX_UNSET 0xFFFFFFFF
// Sentinel for LedPreview.statusLedColor: "no override". The status LED keeps
// showing its input-mode color. Used by previews that don't carry a color
// (web config, boot cue, etc.).
#define LED_PREVIEW_STATUS_COLOR_UNSET 0xFFFFFFFF

// Live LED options pushed from the web config (core 0) to the running LED
// controller (core 1). Only user-tunable scalars; board properties are
// unaffected. Not persisted — the full config is written on Save.
struct LedPreview
{
    uint32_t ledMode;
    // Per-mode speed, indexed by LedMode (0-100 percent config value).
    // 7 = one entry per LED mode (Custom .. Fire).
    uint32_t ledSpeed[7];
    uint32_t ledSpeedCount;
    // Per-mode brightness (0-255), indexed by LedMode.
    uint32_t brightnessByMode[7];
    uint32_t brightnessByModeCount;
    // Per-mode normal/pressed colors, indexed by LedMode.
    uint32_t colorNormalByMode[7];
    uint32_t colorPressedByMode[7];
    uint32_t colorCount;
    uint32_t ledTimeout;       // inactivity timeout in seconds (0 = always on)
    // Mode indicator LED toggle. LED_PREVIEW_STATUS_UNSET = leave untouched;
    // otherwise 1 = on, 0 = off.
    uint32_t statusLedEnabled;
    // Mode indicator LED minimum brightness (0-255). LED_PREVIEW_MIN_UNSET =
    // leave untouched.
    uint32_t statusLedBrightnessMinimum;
    // Mode indicator LED brightness cap (0-255). LED_PREVIEW_MAX_UNSET =
    // leave untouched.
    uint32_t statusLedBrightnessMaximum;
    // Mode indicator LED color override (mini-menu hex color spinner preview).
    // LED_PREVIEW_STATUS_COLOR_UNSET = no override (input-mode color).
    uint32_t statusLedColor;
    // Per-key colors for custom mode. A value of 0 (or no entry) uses Custom
    // mode's colorNormalByMode[0] / colorPressedByMode[0].
    uint32_t ledNormalColorCount;
    uint32_t ledNormalColors[MAX_KEYS];
    uint32_t ledPressedColorCount;
    uint32_t ledPressedColors[MAX_KEYS];
};

// Storage manager for board config, LED options, and thread-safe settings
class Storage {
public:
	Storage(Storage const&) = delete;
	void operator=(Storage const&)  = delete;
	static Storage& getInstance() // Thread-safe storage ensures cross-thread talk
	{
		static Storage instance;
		return instance;
	}

	Config& getConfig() { return config; }
	KeyMapping& getKeyMapping() { return config.keyMapping; }
	LEDOptions& getLedOptions() { return config.ledOptions; }
	// On-screen display options (SSD1306 over I2C). Physical wiring (I2C
	// block/pins) is re-applied from the board config at load; the rest is user
	// config edited via the web config or the on-device mini menu.
	DisplayOptions& getDisplayOptions() { return config.displayOptions; }
	// On-device menu active flag. Set by the core-1 DisplayController when a
	// menu/remap screen is showing; core 0 checks it to suppress USB input.
	void SetMenuActive(bool active) { menuActive = active; }
	bool GetMenuActive() { return menuActive; }
	// Boot window flag for touch-only boards with no physical config button:
	// core 0 arms the window at boot and the color keypad shows a "hold key 1"
	// hint in its footer while it is open.
	void setBootWindowActive(bool active) { bootWindowActive = active; }
	bool getBootWindowActive() { return bootWindowActive; }
	// Runtime-only FPS overlay, armed by holding the third on-screen key during
	// the touch boot window. Not persisted.
	void setShowFps(bool show) { showFps = show; }
	bool getShowFps() { return showFps; }
	// Any touch point on the panel, including the top bar and gaps. The LED
	// controller uses this to wake/reset its inactivity timeout.
	void setTouchActive(bool active) { touchActive = active; }
	bool getTouchActive() { return touchActive; }
	// One-shot "toggle the on-device menu" request from a core-0 "toggle menu"
	// hotkey. Consumed (and cleared) by the core-1 DisplayController, which
	// flips between the layout and the menu. A volatile bool suffices: a press
	// is edge-triggered and the controller polls it every core-1 loop.
	void requestMenuToggle() { menuToggleRequested = true; }
	bool consumeMenuToggle() {
		const bool request = menuToggleRequested;
		menuToggleRequested = false;
		return request;
	}
	int32_t getWebConfigPin() { return config.webConfigPin; }
	// Global MIDI output options (channel 0-15, velocity 1-127). Defaults are
	// 0 / 127 for configs without the field.
	uint32_t getMidiChannel() {
		return config.has_midiOptions ? config.midiOptions.channel : 0;
	}
	uint32_t getMidiVelocity() {
		return config.has_midiOptions ? config.midiOptions.velocity : 127;
	}
	void setMidiChannel(uint32_t channel) {
		config.midiOptions.channel = channel;
		config.has_midiOptions = true;
	}
	void setMidiVelocity(uint32_t velocity) {
		config.midiOptions.velocity = velocity;
		config.has_midiOptions = true;
	}
	// Input mode used at boot when no boot-mode pin is held. INPUT_MODE_CONFIG
	// is never a valid default (config mode is entered via the web config pin),
	// so it maps to keyboard; this also keeps old configs without the field on
	// keyboard mode.
	InputMode getDefaultInputMode() {
		if (!config.has_defaultInputMode || config.defaultInputMode == INPUT_MODE_CONFIG)
			return INPUT_MODE_KEYBOARD;
		return config.defaultInputMode;
	}
	void setDefaultInputMode(InputMode mode) {
		config.defaultInputMode = mode;
		config.has_defaultInputMode = true;
	}
	// Gamepad options (used when the default input mode is a gamepad mode).
	// SOCD cleaning mode; defaults to up-priority (SOCD_MODE_UP_PRIORITY = 0)
	// for configs without the field.
	SOCDMode getSocdMode() {
		return config.has_socdMode ? config.socdMode : SOCD_MODE_UP_PRIORITY;
	}
	void setSocdMode(SOCDMode mode) {
		config.socdMode = mode;
		config.has_socdMode = true;
	}
	// D-pad presentation mode; defaults to digital (d-pad hat) for configs
	// without the field.
	DpadMode getDpadMode() {
		return config.has_dpadMode ? config.dpadMode : DPAD_MODE_DIGITAL;
	}
	void setDpadMode(DpadMode mode) {
		config.dpadMode = mode;
		config.has_dpadMode = true;
	}
	// Nintendo face-button layout on Switch Pro. Off (Xbox layout) by default.
	bool getUseNintendoLayout() {
		return config.has_useNintendoLayout ? config.useNintendoLayout : false;
	}
	void setUseNintendoLayout(bool enabled) {
		config.useNintendoLayout = enabled;
		config.has_useNintendoLayout = true;
	}
	// Gamepad control mapping (per-pin masks), independent of the keyboard /
	// MIDI key mapping. Per profile; this is the active profile's working copy.
	GamepadMapping& getGamepadMapping() {
		return config.gamepadMapping;
	}
	uint32_t getGamepadMask(uint32_t pin) {
		return config.has_gamepadMapping && pin < config.gamepadMapping.masks_count
			? config.gamepadMapping.masks[pin] : 0;
	}
	pb_size_t getGamepadMasksCount() {
		return config.has_gamepadMapping ? config.gamepadMapping.masks_count : 0;
	}
	void setGamepadMappingCount(pb_size_t count) {
		config.gamepadMapping.masks_count = count > MAX_KEYS ? MAX_KEYS : count;
		config.has_gamepadMapping = true;
	}
	// Touch ring per-mode behavior. The ring is interpreted differently by each
	// input mode:
	//   ringStickTarget (gamepad): 0 = left stick, 1 = right stick.
	//   ringKeyboardMode: 0 = off, 1 = scroll, 2 = volume.
	//   ringScrollAxis: 0 = vertical, 1 = horizontal (keyboard scroll mode).
	//   ringMidiBehavior: 0 = off, 1 = pitch bend.
	uint32_t getRingStickTarget() {
		return config.has_ringOptions && config.ringOptions.has_ringStickTarget ? config.ringOptions.ringStickTarget : 1; // default right
	}
	void setRingStickTarget(uint32_t v) {
		config.ringOptions.ringStickTarget = v;
		config.ringOptions.has_ringStickTarget = true;
		config.has_ringOptions = true;
	}
	uint32_t getRingKeyboardMode() {
		return config.has_ringOptions && config.ringOptions.has_ringKeyboardMode ? config.ringOptions.ringKeyboardMode : 2; // default volume
	}
	void setRingKeyboardMode(uint32_t v) {
		config.ringOptions.ringKeyboardMode = v;
		config.ringOptions.has_ringKeyboardMode = true;
		config.has_ringOptions = true;
	}
	uint32_t getRingScrollAxis() {
		return config.has_ringOptions && config.ringOptions.has_ringScrollAxis ? config.ringOptions.ringScrollAxis : 0;
	}
	void setRingScrollAxis(uint32_t v) {
		config.ringOptions.ringScrollAxis = v;
		config.ringOptions.has_ringScrollAxis = true;
		config.has_ringOptions = true;
	}
	uint32_t getRingMidiBehavior() {
		return config.has_ringOptions && config.ringOptions.has_ringMidiBehavior ? config.ringOptions.ringMidiBehavior : 1; // default pitch bend
	}
	void setRingMidiBehavior(uint32_t v) {
		config.ringOptions.ringMidiBehavior = v;
		config.ringOptions.has_ringMidiBehavior = true;
		config.has_ringOptions = true;
	}
	// USB serial (CDC) command interface. Off by default; the board must reboot
	// after toggling it because the USB descriptors are fixed at enumeration.
	bool getSerialConfigEnabled() {
		return config.has_serialConfigEnabled ? config.serialConfigEnabled : false;
	}
	void setSerialConfigEnabled(bool enabled) {
		config.serialConfigEnabled = enabled;
		config.has_serialConfigEnabled = true;
	}
	// Profile support: all four profiles live in config.profiles (index 0 =
	// base, 1-3 = alternates). The active profile is copied into the working
	// top-level fields (keyMapping / gamepadMapping / macroIndices /
	// midiOptions / ledOptions) at boot, which is what the drivers read.
	// Switching takes effect on the next boot.
	uint32_t getActiveProfile() {
		return config.has_activeProfile ? config.activeProfile : 0;
	}
	void setActiveProfile(uint32_t profile) {
		config.activeProfile = profile;
		config.has_activeProfile = true;
	}
	Profile* getProfile(uint32_t index) {
		return (index < config.profiles_count) ? &config.profiles[index] : nullptr;
	}
	pb_size_t getProfileCount() { return config.profiles_count; }
	// Bytes of the emulated EEPROM (flash region) holding the saved config,
	// including the footer. 0 when nothing has been saved yet.
	uint32_t getEepromUsedBytes();
	// Global macros (M1-M8). Per-key triggers reference these by 1-based
	// index. The definitions are global; the triggers are per profile
	// (Profile.macroIndices, working copy in config.macroIndices).
	Macro* getMacros() { return config.macros; }
	pb_size_t getMacroCount() { return config.macros_count; }
	// Configurable hotkeys (see HotkeyEntry): simultaneous key combos that
	// trigger an action. Global, not per-profile. Matched in array order.
	HotkeyEntry* getHotkeys() { return config.hotkeys; }
	pb_size_t getHotkeyCount() { return config.hotkeys_count; }
	void setHotkeyCount(pb_size_t count) {
		config.hotkeys_count = count > MAX_HOTKEYS ? MAX_HOTKEYS : count;
	}
	// Configurable boot keys (see BootKey): hold a key at power-on to boot
	// directly into an input mode. Global, matched in list order.
	BootKey* getBootKeys() { return config.bootKeys; }
	pb_size_t getBootKeyCount() { return config.bootKeys_count; }
	void setBootKeyCount(pb_size_t count) {
		config.bootKeys_count = count > MAX_BOOT_KEYS ? MAX_BOOT_KEYS : count;
	}
	// Per-frame hotkey runtime state, set by the hotkey controller (core 0)
	// and read by the input drivers (also core 0), so plain members suffice.
	// Not persisted.
	// KeyMask of the trigger keys of whichever hotkey fired this frame; drivers
	// skip these pins so the combo doesn't also emit its normal output.
	KeyMask hotkeySuppressed;
	// Macro (1-8) being played because a hotkey fired, 0 = none. Cleared when
	// the hotkey combo is released.
	uint8_t hotkeyMacroIndex = 0;
	// Boot-mode shortcut pin (USB bootloader), from the board's PIN_BOOT define.
	// A physical board property (like the web config pin), never a user setting.
	int32_t getBootPin() { return bootPin; }
	// Capacitive touch pin mask, from the board's TOUCH_GPxx defines. A physical
	// board property (like the web config pin), never a user setting.
	GpioMask getTouchPinMask() { return touchPinMask; }
	// Matrix input mode (rows/cols > 0) is a physical board property from the
	// MATRIX_* defines. In matrix mode the key state mask bit N is the linear
	// matrix key (row N/COLS, col N%COLS) rather than a GPIO.
	bool isMatrixMode() { return matrixRows > 0 && matrixCols > 0; }
	uint8_t getMatrixRows() { return matrixRows; }
	uint8_t getMatrixCols() { return matrixCols; }
	const Pin_t* getMatrixRowPins() { return matrixRowPins; }
	const Pin_t* getMatrixColPins() { return matrixColPins; }
	// Scan polarity (board property). false = active-low: rows idle high and
	// driven low to scan, columns pulled up, a pressed column reads low
	// (diodes point toward the row pins). true = active-high: rows idle low and
	// driven high to scan, columns pulled down, a pressed column reads high
	// (diodes point toward the column pins).
	bool isMatrixActiveHigh() { return matrixActiveHigh; }

	// Total number of keys the board can report: rows*cols for matrix boards,
	// NUM_BANK0_GPIOS for direct boards. Bounds the debounce / driver / web
	// config loops (direct boards never exceed the GPIO count even though the
	// key-state mask can hold MAX_KEYS).
	uint32_t getKeyCount() {
		return isMatrixMode()
			? (uint32_t)matrixRows * matrixCols
			: (uint32_t)NUM_BANK0_GPIOS;
	}

	bool isPinMappable(Pin_t pin);

	void init();
	bool save();
	bool save(const bool force);
	// Copy the active profile into the working top-level fields the drivers
	// read. Called at boot and after the active profile is edited via the web
	// config.
	void applyActiveProfile();
	void SetConfigMode(bool); 			// Config Mode (on-boot)
	bool GetConfigMode();

	void SetConfigButtonVisible(bool);	// Config button visibility (on-boot)
	bool GetConfigButtonVisible();

	// Core0 -> Core1 key state sharing. The mask is wider than a single word,
	// so writes use a seqlock (keyStateSeq) instead of relying on atomic 32-bit
	// stores. core0 readers share the writer's core and can read keyState
	// directly; core1 (LED controller) must go through getKeyState().
	void publishKeyState(const KeyMask&);
	KeyMask getKeyState();
	KeyMask keyState;

	// Core0 -> Core1 live LED preview (web config, not persisted). Publish from
	// the web config handler; the LED controller consumes on its update loop.
	void publishLedPreview(const LedPreview&);
	bool consumeLedPreview(LedPreview&);

	// Seed a LedPreview from the current working config (ledOptions + key
	// mapping) so a live update can publish the full theme state. Used by the
	// boot-window restore and the serial LED commands.
	void buildLedPreviewFromConfig(LedPreview& preview);

	void ResetSettings(); 				// EEPROM Reset Feature

private:
	Storage() : keyState(), keyStateSeq(0) {}
	bool CONFIG_MODE = false; 			// Config mode (boot)
	bool CONFIG_BUTTON_VISIBLE = false; // Config button visible (boot)
	Config config;
	int32_t bootPin = -1; 				// Boot-mode shortcut pin (board property)
	GpioMask touchPinMask = 0; 			// Capacitive touch pins (board property)
	// Matrix geometry (board property). rows*cols <= MAX_KEYS keys.
	uint8_t matrixRows = 0;
	uint8_t matrixCols = 0;
	Pin_t matrixRowPins[NUM_BANK0_GPIOS] = {};
	Pin_t matrixColPins[NUM_BANK0_GPIOS] = {};
	bool matrixActiveHigh = false; 	// scan polarity (board property)
	// Key-state seqlock: bumped by publishKeyState so core1 readers can detect
	// a torn multi-word mask. Even = stable, odd = write in progress.
	volatile uint32_t keyStateSeq = 0;
	volatile uint32_t ledPreviewGen = 0;
	LedPreview ledPreview;
	uint32_t lastConsumedLedPreviewGen = 0;
	volatile bool menuActive = false; // on-device menu showing (set by core 1)
	volatile bool menuToggleRequested = false; // core-0 hotkey -> core-1 toggle
	volatile bool bootWindowActive = false; // touch config boot hint window
	volatile bool showFps = false; // runtime FPS overlay (third key at boot)
	volatile bool touchActive = false; // any panel touch, for LED wake
};

#endif

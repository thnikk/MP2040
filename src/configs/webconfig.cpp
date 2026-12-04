#include "configs/webconfig.h"
#include "config.pb.h"

#include "storagemanager.h"
#include "configmanager.h"
#include "system.h"
#include "matrix.h"
#include "touch/TouchGpio.h"
#include "touch/TouchRing.h"
#include "types.h"
#include "version.h"
#include "helper.h"

#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include <pico/types.h>
#include <hardware/gpio.h>

// HTTPD Includes
#include <ArduinoJson.h>
#include "rndis.h"
#include "fs.h"
#include "fscustom.h"
#include "fsdata.h"
#include "lwip/apps/httpd.h"
#include "lwip/def.h"
#include "lwip/mem.h"

#define PATH_CGI_ACTION "/cgi/action"

// Max size of the raw HTTP POST payload (characters). Kept separate from the
// parsed JSON document size below.
#define LWIP_HTTPD_POST_MAX_PAYLOAD_LEN (1024 * 16)

// Max size of a parsed JSON document. getOptions builds the full config tree
// (key maps + all four profiles + macros + per-key LED arrays) into one
// document; each ArduinoJson value occupies a fixed-size slot, so this must be
// big enough or the tail (profiles / matrix) is silently dropped on the real
// hardware. The key-indexed arrays are emitted at getKeyCount() (12 on the
// MacroPad, 30 on direct boards), so the tree tops out around 33KB of slots;
// 40KB covers that with headroom. This pool coexists with the serialized
// response string and the static returnData buffer, so it must stay well under
// the ~100KB C-heap or a failed allocation aborts (the build is
// -fno-exceptions) and the board locks up.
#define LWIP_HTTPD_JSON_DOC_SIZE (1024 * 40)

// Small JSON documents: a handful of scalar fields or a short array of pin
// indices. Only getOptions / get_post_data need the large doc above.
#define LWIP_HTTPD_JSON_SMALL_SIZE (1024 * 2)

// Mode indicator LED (board-fixed pin). -1 = the board has no status LED.
#ifndef STATUS_LED_PIN
#define STATUS_LED_PIN -1
#endif

using namespace std;

extern struct fsdata_file file__index_html[];

static const uint32_t rebootDelayMs = 500;
static string http_post_uri;
static char http_post_payload[LWIP_HTTPD_POST_MAX_PAYLOAD_LEN];
static uint16_t http_post_payload_len = 0;
static absolute_time_t rebootDelayTimeout = nil_time;
static System::BootMode rebootMode = System::BootMode::DEFAULT;

static uint32_t systemFlashSize;

// ---- long-polled /api/getPinState ---------------------------------------
// The web UI keeps a single HTTP request open instead of polling. httpd's
// async-read path parks the connection (fs_read_async returns FS_READ_DELAYED)
// and we answer it from WebConfig::loop() only when the debounced key state
// changes, so idle traffic is zero. Clients immediately re-request after each
// response, giving change-driven updates with no fixed interval.
//
// Note: the repo's lib/httpd/fs.h uses the older fs_file layout while the
// pico-sdk httpd.c uses its own; the overlapping fields line up for the
// fields we touch (data/len/index/pextension), so this works in practice.

#define MAX_PENDING_PIN_STATE 4

struct PinStateFile
{
    struct fs_file *file;    // the parked HTTP request (valid until fs_close)
    fs_wait_cb callback;     // httpd's http_continue, filled by fs_wait_read_custom
    void *callbackArg;
    bool ready;
    char data[384];          // full HTTP response (header + JSON body)
};

static PinStateFile *pendingPinState[MAX_PENDING_PIN_STATE] = {};
static KeyMask lastDeliveredPinState;
static bool hasDeliveredPinState = false; // force a snapshot on first request

// Ring state change detection: the ring reports a continuous angle, so unlike
// the binary key mask it changes on every read. Deliver ring updates at a
// modest rate (RING_DELIVERY_MIN_INTERVAL_MS) so a sliding finger doesn't flood
// lwIP / the client; button presses are never throttled.
#define RING_DELIVERY_MIN_INTERVAL_MS 33
static int lastDeliveredRingAngle = -1; // -1: no snapshot delivered yet
static int lastDeliveredRingMagnitude = -1; // -1: no snapshot delivered yet
static bool lastDeliveredRingActive = false;
static absolute_time_t lastRingDeliveryTime = nil_time;

static void deliverPinState();

void WebConfig::setup() {
    // System Flash Size must be called once
    systemFlashSize = System::getPhysicalFlash();
    rndis_init();
}

void WebConfig::loop() {
    // rndis http server requires inline functions (non-class)
    rndis_task();

    // Answer any parked /api/getPinState requests when the key state changed.
    deliverPinState();

    if (!is_nil_time(rebootDelayTimeout) && time_reached(rebootDelayTimeout)) {
        System::reboot(rebootMode);
    }
}

enum class HttpStatusCode
{
    _200,
    _400,
    _500,
};

struct DataAndStatusCode
{
    DataAndStatusCode(string&& data, HttpStatusCode statusCode) :
        data(std::move(data)),
        statusCode(statusCode)
    {}

    string data;
    HttpStatusCode statusCode;
};

// **** WEB SERVER Overrides and Special Functionality ****
int set_file_data(fs_file* file, const DataAndStatusCode& dataAndStatusCode)
{
    static string returnData;

    const char* statusCodeStr = "";
    switch (dataAndStatusCode.statusCode)
    {
        case HttpStatusCode::_200: statusCodeStr = "200 OK"; break;
        case HttpStatusCode::_400: statusCodeStr = "400 Bad Request"; break;
        case HttpStatusCode::_500: statusCodeStr = "500 Internal Server Error"; break;
    }

    returnData.clear();
    returnData.append("HTTP/1.0 ");
    returnData.append(statusCodeStr);
    returnData.append("\r\n");
    returnData.append(
        "Server: MP2040 " MP2040VERSION "\r\n"
        "Content-Type: application/json\r\n"
        "Access-Control-Allow-Origin: *\r\n"
        "Content-Length: "
    );
    returnData.append(std::to_string(dataAndStatusCode.data.length()));
    returnData.append("\r\n\r\n");
    returnData.append(dataAndStatusCode.data);

    file->data = returnData.c_str();
    file->len = returnData.size();
    file->index = file->len;
    file->http_header_included = file->http_header_included;
    file->pextension = NULL;

    return 1;
}

int set_file_data(fs_file *file, string&& data)
{
    if (data.empty())
        return 0;
    return set_file_data(file, DataAndStatusCode(std::move(data), HttpStatusCode::_200));
}

DynamicJsonDocument get_post_data()
{
    DynamicJsonDocument doc(LWIP_HTTPD_JSON_DOC_SIZE);
    deserializeJson(doc, http_post_payload, http_post_payload_len);
    return doc;
}

// -----------------------------------------------------
// Profile JSON helpers
// -----------------------------------------------------

static void writeKeyMappingJson(JsonObject obj, const KeyMapping& km)
{
    JsonArray keycodes = obj.createNestedArray("keycodes");
    JsonArray modifiers = obj.createNestedArray("modifierMasks");
    JsonArray midiNotes = obj.createNestedArray("midiNotes");
    JsonArray midiVelocities = obj.createNestedArray("midiVelocities");
    // Emit one entry per key the board actually has; the UI derives its key
    // count from the array length. Keep it under the pool budget.
    const uint32_t keyCount = Storage::getInstance().getKeyCount();
    for (Pin_t pin = 0; pin < (Pin_t)keyCount; pin++)
    {
        keycodes.add(pin < (Pin_t)km.keycodes_count ? km.keycodes[pin] : 0);
        modifiers.add(pin < (Pin_t)km.modifierMasks_count ? km.modifierMasks[pin] : 0);
        midiNotes.add(pin < (Pin_t)km.midiNotes_count ? km.midiNotes[pin] : 0);
        midiVelocities.add(pin < (Pin_t)km.midiVelocities_count ? km.midiVelocities[pin] : 0);
    }
#if defined(MP2040_KEYPAD_ICONS) && MP2040_KEYPAD_ICONS
    JsonArray iconIds = obj.createNestedArray("iconIds");
    const uint32_t iconCapacity =
        (uint32_t)(sizeof(km.iconIds) / sizeof(km.iconIds[0]));
    const uint32_t iconCount = keyCount < iconCapacity ? keyCount : iconCapacity;
    for (Pin_t pin = 0; pin < (Pin_t)iconCount; pin++)
        iconIds.add(pin < (Pin_t)km.iconIds_count ? km.iconIds[pin] : 0);
#endif
}

// Serialize one profile's editable fields. `profile` may be null for a slot
// not present in flash yet; the working top-level config is used as the
// fallback so the UI always sees editable profiles.
static void writeProfileJson(JsonObject obj, const Profile* profile)
{
    const Config& config = Storage::getInstance().getConfig();
    const KeyMapping& km = (profile && profile->has_keyMapping) ? profile->keyMapping : config.keyMapping;
    writeKeyMappingJson(obj, km);

    const uint32_t channel = (profile && profile->has_midiOptions) ? profile->midiOptions.channel
        : (config.has_midiOptions ? config.midiOptions.channel : 0);
    const uint32_t velocity = (profile && profile->has_midiOptions) ? profile->midiOptions.velocity
        : (config.has_midiOptions ? config.midiOptions.velocity : 127);
    JsonObject midi = obj.createNestedObject("midi");
    midi["channel"] = channel;
    midi["velocity"] = velocity;

    // Per-profile gamepad control masks and per-key macro triggers. Fall back
    // to the working copy for a slot that predates these fields.
    const GamepadMapping& gm = (profile && profile->has_gamepadMapping)
        ? profile->gamepadMapping : config.gamepadMapping;
    const uint32_t* macroSource = (profile && profile->macroIndices_count > 0)
        ? profile->macroIndices : config.macroIndices;
    const pb_size_t macroCount = (profile && profile->macroIndices_count > 0)
        ? profile->macroIndices_count : config.macroIndices_count;
    JsonArray gamepadMasks = obj.createNestedArray("gamepadMasks");
    JsonArray macroIndices = obj.createNestedArray("macroIndices");
    const uint32_t keyCount = Storage::getInstance().getKeyCount();
    for (Pin_t pin = 0; pin < (Pin_t)keyCount; pin++)
    {
        gamepadMasks.add(pin < (Pin_t)gm.masks_count ? gm.masks[pin] : 0);
        macroIndices.add(pin < (Pin_t)macroCount ? macroSource[pin] : 0);
    }

    const LEDOptions& lo = config.ledOptions;
    JsonObject led = obj.createNestedObject("led");
    led["ledMode"] = (profile && profile->has_ledMode) ? profile->ledMode : lo.ledMode;
    // Per-key colors for custom mode. Emitted up to the stored count (0 for
    // legacy configs = the UI falls back to the global colors).
    JsonArray ledNormalColors = led.createNestedArray("ledNormalColors");
    JsonArray ledPressedColors = led.createNestedArray("ledPressedColors");
    for (Pin_t pin = 0; pin < (Pin_t)keyCount && pin < (Pin_t)km.ledNormalColors_count; pin++)
        ledNormalColors.add(km.ledNormalColors[pin]);
    for (Pin_t pin = 0; pin < (Pin_t)keyCount && pin < (Pin_t)km.ledPressedColors_count; pin++)
        ledPressedColors.add(km.ledPressedColors[pin]);
}

std::string serialize_json(JsonDocument &doc)
{
    string data;
    serializeJson(doc, data);
    return data;
}

// -----------------------------------------------------
// API handlers
// -----------------------------------------------------

std::string getOptions()
{
    DynamicJsonDocument doc(LWIP_HTTPD_JSON_DOC_SIZE);
    const Config& config = Storage::getInstance().getConfig();
    const KeyMapping& keyMapping = Storage::getInstance().getKeyMapping();
    const LEDOptions& ledOptions = Storage::getInstance().getLedOptions();

    JsonArray keycodes = doc.createNestedArray("keycodes");
    JsonArray modifiers = doc.createNestedArray("modifierMasks");
    JsonArray midiNotes = doc.createNestedArray("midiNotes");
    JsonArray midiVelocities = doc.createNestedArray("midiVelocities");
    JsonArray gamepadMasks = doc.createNestedArray("gamepadMasks");
    const uint32_t keyCount = Storage::getInstance().getKeyCount();
    for (Pin_t pin = 0; pin < (Pin_t)keyCount; pin++)
    {
        keycodes.add(pin < (Pin_t)keyMapping.keycodes_count ? keyMapping.keycodes[pin] : 0);
        modifiers.add(pin < (Pin_t)keyMapping.modifierMasks_count ? keyMapping.modifierMasks[pin] : 0);
        midiNotes.add(pin < (Pin_t)keyMapping.midiNotes_count ? keyMapping.midiNotes[pin] : 0);
        midiVelocities.add(pin < (Pin_t)keyMapping.midiVelocities_count ? keyMapping.midiVelocities[pin] : 0);
        gamepadMasks.add(Storage::getInstance().getGamepadMask(pin));
    }
#if defined(MP2040_KEYPAD_ICONS) && MP2040_KEYPAD_ICONS
    JsonArray iconIds = doc.createNestedArray("iconIds");
    const uint32_t iconCapacity =
        (uint32_t)(sizeof(keyMapping.iconIds) / sizeof(keyMapping.iconIds[0]));
    const uint32_t iconCount = keyCount < iconCapacity ? keyCount : iconCapacity;
    for (Pin_t pin = 0; pin < (Pin_t)iconCount; pin++)
        iconIds.add(pin < (Pin_t)keyMapping.iconIds_count ? keyMapping.iconIds[pin] : 0);
#endif

    // Working copy of the active profile's macro triggers (per-key, 0 = none)
    // and the global macro definitions (M1-M8).
    JsonArray macroIndices = doc.createNestedArray("macroIndices");
    for (Pin_t pin = 0; pin < (Pin_t)keyCount; pin++)
        macroIndices.add(pin < (Pin_t)config.macroIndices_count ? config.macroIndices[pin] : 0);
    JsonArray macros = doc.createNestedArray("macros");
    for (pb_size_t m = 0; m < 8; m++)
    {
        JsonObject macroJson = macros.createNestedObject();
        JsonArray steps = macroJson.createNestedArray("steps");
        if (m < config.macros_count)
        {
            const Macro& macro = config.macros[m];
            for (pb_size_t s = 0; s < macro.steps_count; s++)
            {
                JsonObject stepJson = steps.createNestedObject();
                stepJson["keycode"] = macro.steps[s].keycode;
                stepJson["modifiers"] = macro.steps[s].modifiers;
                stepJson["holdMs"] = macro.steps[s].holdMs;
                stepJson["delayMs"] = macro.steps[s].delayMs;
            }
        }
    }

    // Configurable hotkeys: simultaneous key combos that trigger an action
    // (SOCD mode, profile switch, macro playback). Global like the macros.
    JsonArray hotkeys = doc.createNestedArray("hotkeys");
    for (pb_size_t h = 0; h < config.hotkeys_count; h++)
    {
        JsonObject hotkeyJson = hotkeys.createNestedObject();
        const HotkeyEntry& hotkey = config.hotkeys[h];
        JsonArray keys = hotkeyJson.createNestedArray("keys");
        for (pb_size_t k = 0; k < hotkey.keys_count; k++)
            keys.add(hotkey.keys[k]);
        hotkeyJson["action"] = (uint8_t)hotkey.action;
    }

    // Configurable boot keys: hold a key at power-on to boot into an input
    // mode. Global like the hotkeys.
    JsonArray bootKeys = doc.createNestedArray("bootKeys");
    for (pb_size_t k = 0; k < config.bootKeys_count; k++)
    {
        JsonObject bootKeyJson = bootKeys.createNestedObject();
        bootKeyJson["pin"] = config.bootKeys[k].pin;
        bootKeyJson["mode"] = (uint8_t)config.bootKeys[k].mode;
    }

    JsonArray mappablePins = doc.createNestedArray("mappablePins");
    for (Pin_t pin = 0; pin < (Pin_t)keyCount; pin++)
    {
        if (Storage::getInstance().isPinMappable(pin))
            mappablePins.add(pin);
    }

    doc["defaultInputMode"] = (uint8_t)Storage::getInstance().getDefaultInputMode();
    doc["debounceInterval"] = Storage::getInstance().getConfig().debounceInterval;
    doc["touchMargin"] = Storage::getInstance().getConfig().touchMargin;
    doc["touchRelease"] = Storage::getInstance().getConfig().touchRelease;
    // Board property: whether this board has capacitive touch pads (the UI
    // hides the touch margin/release settings when false).
    doc["touch"]["hasTouchPads"] = Storage::getInstance().getTouchPinMask() != 0;
    doc["serialConfigEnabled"] = Storage::getInstance().getSerialConfigEnabled();
    doc["midi"]["channel"] = Storage::getInstance().getMidiChannel();
    doc["midi"]["velocity"] = Storage::getInstance().getMidiVelocity();
    doc["gamepad"]["socdMode"] = (uint8_t)Storage::getInstance().getSocdMode();
    doc["gamepad"]["dpadMode"] = (uint8_t)Storage::getInstance().getDpadMode();
    doc["gamepad"]["useNintendoLayout"] = Storage::getInstance().getUseNintendoLayout();
    doc["ring"]["ringStickTarget"] = Storage::getInstance().getRingStickTarget();
    doc["ring"]["ringKeyboardMode"] = Storage::getInstance().getRingKeyboardMode();
    doc["ring"]["ringScrollAxis"] = Storage::getInstance().getRingScrollAxis();
    doc["ring"]["ringMidiBehavior"] = Storage::getInstance().getRingMidiBehavior();

    doc["led"]["dataPin"] = ledOptions.dataPin;
    doc["led"]["ledFormat"] = ledOptions.ledFormat;
    doc["led"]["ledsPerKey"] = ledOptions.ledsPerKey;
    doc["led"]["ledCount"] = ledOptions.ledCount;
    JsonArray colorNormalByMode = doc["led"].createNestedArray("colorNormalByMode");
    JsonArray colorPressedByMode = doc["led"].createNestedArray("colorPressedByMode");
    for (uint32_t i = 0; i < 7; i++)
    {
        colorNormalByMode.add(i < ledOptions.colorNormalByMode_count
            ? ledOptions.colorNormalByMode[i] : ledOptions.colorNormal);
        colorPressedByMode.add(i < ledOptions.colorPressedByMode_count
            ? ledOptions.colorPressedByMode[i] : ledOptions.colorPressed);
    }
    doc["led"]["ledMode"] = ledOptions.ledMode;
    doc["led"]["ledSpeed"] = ledOptions.ledSpeed;
    JsonArray ledSpeeds = doc["led"].createNestedArray("ledSpeeds");
    for (uint32_t i = 0; i < 7 && i < ledOptions.ledSpeeds_count; i++)
        ledSpeeds.add(ledOptions.ledSpeeds[i]);
    JsonArray brightnessByMode = doc["led"].createNestedArray("brightnessByMode");
    for (uint32_t i = 0; i < 7; i++)
        brightnessByMode.add(i < ledOptions.brightnessByMode_count
            ? ledOptions.brightnessByMode[i] : ledOptions.brightnessMaximum);
    doc["led"]["ledTimeout"] = ledOptions.ledTimeout;
    doc["led"]["statusLedEnabled"] = ledOptions.statusLedEnabled != 0;
    doc["led"]["statusLedBrightnessMinimum"] = ledOptions.statusLedBrightnessMinimum;
    doc["led"]["statusLedBrightnessMaximum"] = ledOptions.statusLedBrightnessMaximum;
    // Board property: whether this board has a mode indicator LED (the UI
    // hides the status LED toggle when it's false).
    doc["led"]["hasStatusLed"] = isValidPin(STATUS_LED_PIN);

    // Per-key colors for custom mode. Emitted up to the stored count (0 for
    // legacy configs = the UI falls back to the global colors).
    JsonArray ledNormalColors = doc["led"].createNestedArray("ledNormalColors");
    JsonArray ledPressedColors = doc["led"].createNestedArray("ledPressedColors");
    for (Pin_t pin = 0; pin < (Pin_t)keyCount && pin < (Pin_t)keyMapping.ledNormalColors_count; pin++)
        ledNormalColors.add(keyMapping.ledNormalColors[pin]);
    for (Pin_t pin = 0; pin < (Pin_t)keyCount && pin < (Pin_t)keyMapping.ledPressedColors_count; pin++)
        ledPressedColors.add(keyMapping.ledPressedColors[pin]);

    JsonArray pinLedIndices = doc["led"].createNestedArray("pinLedIndices");
    for (Pin_t pin = 0; pin < (Pin_t)keyCount; pin++)
        pinLedIndices.add(pin < (Pin_t)ledOptions.pinLedIndices_count ? ledOptions.pinLedIndices[pin] : -1);

    doc["webConfigPin"] = Storage::getInstance().getWebConfigPin();
    // Board-fixed boot loader (USB) pin, shown for reference in the Boot Keys
    // section. Not user-editable, like webConfigPin.
    doc["bootPin"] = Storage::getInstance().getBootPin();

    // Board-fixed USB host port presence (see BoardConfig.h USB_HOST_PIN_DP).
    // Without one, PS4/PS5 modes run unauthenticated (8-minute console
    // timeout); the frontend shows a hint instead of hiding them.
#ifdef USB_HOST_PIN_DP
    doc["hasUsbHostPort"] = true;
#else
    doc["hasUsbHostPort"] = false;
#endif

    // Display options (SSD1306 over I2C). The physical wiring (i2c block/pins)
    // is board-fixed; the rest is user config.
    const DisplayOptions& display = Storage::getInstance().getDisplayOptions();
    doc["display"]["enabled"] = display.enabled;
    doc["display"]["hasDisplay"] = Storage::getInstance().getDisplayOptions().sdaPin >= 0;
    // Board property: the display is a color touch keypad whose cells are the
    // board's "LEDs". The web UI uses the LED color fields for button colors
    // even though there is no addressable strip (dataPin < 0).
#if defined(MATRIX_TOUCH_KEYPAD) && MATRIX_TOUCH_KEYPAD
    doc["display"]["colorKeypad"] = true;
#else
    doc["display"]["colorKeypad"] = false;
#endif
    doc["display"]["size"] = display.size;
    doc["display"]["flip"] = display.flip;
    doc["display"]["invert"] = display.invert;
    doc["display"]["buttonLayout"] = display.buttonLayout;
    doc["display"]["orientation"] = display.orientation;
    doc["display"]["startX"] = display.startX;
    doc["display"]["startY"] = display.startY;
    doc["display"]["buttonRadius"] = display.buttonRadius;
    doc["display"]["buttonPadding"] = display.buttonPadding;
    doc["display"]["splashMode"] = display.splashMode;
    doc["display"]["splashDuration"] = display.splashDuration;
    doc["display"]["displaySaverTimeout"] = display.displaySaverTimeout;
    doc["display"]["displaySaverMode"] = display.displaySaverMode;
    doc["display"]["inputHistoryEnabled"] = display.inputHistoryEnabled;
    doc["display"]["inputHistoryTimeout"] = display.inputHistoryTimeout;
    doc["display"]["menuUpPin"] = display.menuUpPin;
    doc["display"]["menuDownPin"] = display.menuDownPin;
    doc["display"]["menuLeftPin"] = display.menuLeftPin;
    doc["display"]["menuRightPin"] = display.menuRightPin;
    doc["display"]["menuSelectPin"] = display.menuSelectPin;
    doc["display"]["menuBackPin"] = display.menuBackPin;

    // Matrix input mode geometry (board property). rows/cols are 0 when the
    // board is in direct-pin mode.
    doc["matrix"]["rows"] = Storage::getInstance().getMatrixRows();
    doc["matrix"]["cols"] = Storage::getInstance().getMatrixCols();
    doc["matrix"]["enabled"] = Storage::getInstance().isMatrixMode();

    // Profiles: the active profile index plus all four editable profiles. The
    // top-level arrays above are the working copy of the active profile.
    doc["activeProfile"] = Storage::getInstance().getActiveProfile();
    JsonArray profiles = doc.createNestedArray("profiles");
    for (pb_size_t i = 0; i < 4; i++)
    {
        JsonObject profileJson = profiles.createNestedObject();
        writeProfileJson(profileJson, Storage::getInstance().getProfile(i));
    }

    return serialize_json(doc);
}

std::string setOptions()
{
    DynamicJsonDocument doc = get_post_data();

    // Which profile is being edited? Defaults to the active profile so old
    // clients without the field keep editing the profile in use.
    uint32_t profileIndex = Storage::getInstance().getActiveProfile();
    if (doc["profileIndex"].is<int>())
        profileIndex = doc["profileIndex"].as<uint32_t>();
    if (profileIndex >= 4)
        profileIndex = 0;

    Config& config = Storage::getInstance().getConfig();
    if (config.profiles_count <= profileIndex)
    {
        // Guard against a missing slot (init() normally seeds all four); copy
        // the base profile into any gaps.
        for (pb_size_t i = config.profiles_count; i <= profileIndex && i < 4; i++)
        {
            config.profiles[i] = config.profiles[0];
        }
        config.profiles_count = profileIndex + 1;
    }

    Profile& profile = config.profiles[profileIndex];
    profile.has_keyMapping = true;
    KeyMapping& keyMapping = profile.keyMapping;
    JsonArray keycodes = doc["keycodes"];
    JsonArray modifiers = doc["modifierMasks"];
    JsonArray midiNotes = doc["midiNotes"];
    JsonArray midiVelocities = doc["midiVelocities"];
    // Store the array length the client sent (capped at MAX_KEYS) so the
    // stored counts match what getOptions emits, keeping the JSON small.
    keyMapping.keycodes_count = keycodes.size() > MAX_KEYS ? MAX_KEYS : keycodes.size();
    for (Pin_t pin = 0; pin < (Pin_t)keyMapping.keycodes_count; pin++)
        keyMapping.keycodes[pin] = keycodes[pin];
    keyMapping.modifierMasks_count = modifiers.size() > MAX_KEYS ? MAX_KEYS : modifiers.size();
    for (Pin_t pin = 0; pin < (Pin_t)keyMapping.modifierMasks_count; pin++)
        keyMapping.modifierMasks[pin] = modifiers[pin];
    keyMapping.midiNotes_count = midiNotes.size() > MAX_KEYS ? MAX_KEYS : midiNotes.size();
    for (Pin_t pin = 0; pin < (Pin_t)keyMapping.midiNotes_count; pin++)
        keyMapping.midiNotes[pin] = midiNotes[pin];
    keyMapping.midiVelocities_count = midiVelocities.size() > MAX_KEYS ? MAX_KEYS : midiVelocities.size();
    for (Pin_t pin = 0; pin < (Pin_t)keyMapping.midiVelocities_count; pin++)
        keyMapping.midiVelocities[pin] = midiVelocities[pin];

#if defined(MP2040_KEYPAD_ICONS) && MP2040_KEYPAD_ICONS
    JsonArray iconIds = doc["iconIds"];
    // The generated field is sized for this board's keypad (16 entries), not
    // MAX_KEYS; cap the client array so a malformed request can't overflow it.
    const uint32_t iconCapacity =
        (uint32_t)(sizeof(keyMapping.iconIds) / sizeof(keyMapping.iconIds[0]));
    keyMapping.iconIds_count = iconIds.size() > iconCapacity ? iconCapacity : iconIds.size();
    for (Pin_t pin = 0; pin < (Pin_t)keyMapping.iconIds_count; pin++)
        keyMapping.iconIds[pin] = iconIds[pin] | 0;
#endif

    // Per-profile gamepad control mapping: written into the edited profile,
    // like the key mapping above. The working top-level copy is refreshed by
    // applyActiveProfile() below when this is the active profile.
    JsonArray gamepadMasks = doc["gamepadMasks"];
    pb_size_t gamepadMasksCount = gamepadMasks.size() > MAX_KEYS ? MAX_KEYS : gamepadMasks.size();
    if (gamepadMasksCount > 0)
    {
        profile.has_gamepadMapping = true;
        profile.gamepadMapping.masks_count = gamepadMasksCount;
        for (Pin_t pin = 0; pin < (Pin_t)gamepadMasksCount; pin++)
            profile.gamepadMapping.masks[pin] = gamepadMasks[pin];
    }

    if (doc["defaultInputMode"].is<int>())
        Storage::getInstance().setDefaultInputMode((InputMode)doc["defaultInputMode"].as<int>());

    JsonObject gamepad = doc["gamepad"];
    if (!gamepad.isNull())
    {
        if (gamepad["socdMode"].is<int>())
            Storage::getInstance().setSocdMode((SOCDMode)gamepad["socdMode"].as<int>());
        if (gamepad["dpadMode"].is<int>())
        {
            int dpadMode = gamepad["dpadMode"].as<int>();
            if (dpadMode < 0) dpadMode = 0;
            if (dpadMode > 2) dpadMode = 2;
            Storage::getInstance().setDpadMode((DpadMode)dpadMode);
        }
        if (gamepad["useNintendoLayout"].is<bool>())
            Storage::getInstance().setUseNintendoLayout(gamepad["useNintendoLayout"].as<bool>());
    }

    JsonObject ring = doc["ring"];
    if (!ring.isNull())
    {
        if (ring["ringStickTarget"].is<int>())
            Storage::getInstance().setRingStickTarget(ring["ringStickTarget"].as<uint32_t>());
        if (ring["ringKeyboardMode"].is<int>())
            Storage::getInstance().setRingKeyboardMode(ring["ringKeyboardMode"].as<uint32_t>());
        if (ring["ringScrollAxis"].is<int>())
            Storage::getInstance().setRingScrollAxis(ring["ringScrollAxis"].as<uint32_t>());
        if (ring["ringMidiBehavior"].is<int>())
            Storage::getInstance().setRingMidiBehavior(ring["ringMidiBehavior"].as<uint32_t>());
    }

    if (doc["debounceInterval"].is<int>())
    {
        uint32_t debounce = doc["debounceInterval"].as<uint32_t>();
        config.debounceInterval = debounce > 100 ? 100 : debounce;
    }

    if (doc["touchMargin"].is<int>())
    {
        uint32_t margin = doc["touchMargin"].as<uint32_t>();
        config.touchMargin = margin > 100 ? 100 : margin;
    }

    if (doc["touchRelease"].is<int>())
    {
        uint32_t release = doc["touchRelease"].as<uint32_t>();
        config.touchRelease = release > 100 ? 100 : release;
    }

    // Apply the touch margin/release live so tuning takes effect without a
    // reboot (re-derives thresholds from the stored baselines).
    TouchGpio::getInstance().applyConfig();

    if (doc["serialConfigEnabled"].is<bool>())
        Storage::getInstance().setSerialConfigEnabled(doc["serialConfigEnabled"].as<bool>());

    // Macro definitions are global (M1-M8), but the per-key triggers belong to
    // the edited profile. An absent key leaves the profile's triggers alone.
    JsonArray macroIndices = doc["macroIndices"];
    if (!macroIndices.isNull())
    {
        profile.macroIndices_count = macroIndices.size() > MAX_KEYS ? MAX_KEYS : macroIndices.size();
        for (Pin_t pin = 0; pin < (Pin_t)profile.macroIndices_count; pin++)
            profile.macroIndices[pin] = macroIndices[pin].as<uint32_t>();
    }

    JsonArray macros = doc["macros"];
    config.macros_count = 0;
    for (pb_size_t m = 0; m < 8 && m < (pb_size_t)macros.size(); m++)
    {
        Macro& macro = config.macros[m];
        macro.steps_count = 0;
        JsonObject macroJson = macros[m];
        JsonArray steps = macroJson["steps"];
        for (pb_size_t s = 0; s < 32 && s < (pb_size_t)steps.size(); s++)
        {
            JsonObject stepJson = steps[s];
            MacroStep& step = macro.steps[s];
            step.keycode = stepJson["keycode"] | 0;
            step.modifiers = stepJson["modifiers"] | 0;
            uint32_t holdMs = stepJson["holdMs"] | 0;
            uint32_t delayMs = stepJson["delayMs"] | 0;
            step.holdMs = holdMs > 5000 ? 5000 : (holdMs == 0 ? 1 : holdMs);
            step.delayMs = delayMs > 5000 ? 5000 : delayMs;
            macro.steps_count++;
        }
        config.macros_count++;
    }

    // Configurable hotkeys (global). Only entries with at least one usable key
    // are stored; out-of-range key indices are dropped.
    JsonArray hotkeys = doc["hotkeys"];
    config.hotkeys_count = 0;
    for (pb_size_t h = 0; h < MAX_HOTKEYS && h < (pb_size_t)hotkeys.size(); h++)
    {
        JsonObject hotkeyJson = hotkeys[h];
        if (hotkeyJson.isNull()) continue;
        JsonArray keys = hotkeyJson["keys"];
        HotkeyEntry& hotkey = config.hotkeys[config.hotkeys_count];
        hotkey.keys_count = 0;
        for (pb_size_t k = 0; k < MAX_HOTKEY_KEYS && k < (pb_size_t)keys.size(); k++)
        {
            uint32_t key = keys[k].as<uint32_t>();
            if (key >= MAX_KEYS) continue;
            hotkey.keys[hotkey.keys_count++] = key;
        }
        if (hotkey.keys_count == 0) continue;
        hotkey.action = (HotkeyAction)(hotkeyJson["action"] | 0);
        config.hotkeys_count++;
    }

    // Configurable boot keys (global). Only entries with a valid pin are
    // stored; out-of-range pins are dropped.
    JsonArray bootKeys = doc["bootKeys"];
    config.bootKeys_count = 0;
    for (pb_size_t k = 0; k < MAX_BOOT_KEYS && k < (pb_size_t)bootKeys.size(); k++)
    {
        JsonObject bootKeyJson = bootKeys[k];
        if (bootKeyJson.isNull()) continue;
        int32_t pin = bootKeyJson["pin"] | -1;
        if (pin < 0 || pin >= (int32_t)MAX_KEYS) continue;
        BootKey& bootKey = config.bootKeys[config.bootKeys_count];
        bootKey.pin = pin;
        bootKey.has_pin = true;
        bootKey.mode = (InputMode)(bootKeyJson["mode"] | INPUT_MODE_KEYBOARD);
        bootKey.has_mode = true;
        config.bootKeys_count++;
    }

    JsonObject midi = doc["midi"];
    if (!midi.isNull())
    {
        profile.has_midiOptions = true;
        if (midi["channel"].is<int>())
            profile.midiOptions.channel = midi["channel"].as<uint32_t>();
        if (midi["velocity"].is<int>())
            profile.midiOptions.velocity = midi["velocity"].as<uint32_t>();
    }

    JsonObject led = doc["led"];
    if (!led.isNull())
    {
        // dataPin/ledFormat/ledCount/ledsPerKey are board properties and are
        // enforced from BoardConfig.h at boot; only user-tunables are editable.
        profile.has_ledMode = true;
        profile.ledMode = led["ledMode"] | profile.ledMode;
        // Per-mode speeds are global (not per-profile). Clamp to 0-100.
        JsonArray ledSpeeds = led["ledSpeeds"];
        if (ledSpeeds.size() > 0)
        {
            config.ledOptions.ledSpeeds_count = 0;
            for (uint32_t i = 0; i < 7 && i < (uint32_t)ledSpeeds.size(); i++)
            {
                uint32_t sp = ledSpeeds[i].as<uint32_t>();
                config.ledOptions.ledSpeeds[i] = sp > 100 ? 100 : sp;
                config.ledOptions.ledSpeeds_count++;
            }
        }
        // Per-mode brightness is global (not per-profile). Clamp to 0-255.
        JsonArray brightnessByMode = led["brightnessByMode"];
        if (brightnessByMode.size() > 0)
        {
            config.ledOptions.brightnessByMode_count = 0;
            for (uint32_t i = 0; i < 7 && i < (uint32_t)brightnessByMode.size(); i++)
            {
                uint32_t b = brightnessByMode[i].as<uint32_t>();
                config.ledOptions.brightnessByMode[i] = b > 255 ? 255 : b;
                config.ledOptions.brightnessByMode_count++;
            }
        }
        // Per-mode normal/pressed colors are global (not per-profile).
        JsonArray colorNormalByMode = led["colorNormalByMode"];
        JsonArray colorPressedByMode = led["colorPressedByMode"];
        if (colorNormalByMode.size() > 0)
        {
            config.ledOptions.colorNormalByMode_count = 0;
            for (uint32_t i = 0; i < 7 && i < (uint32_t)colorNormalByMode.size(); i++)
            {
                config.ledOptions.colorNormalByMode[i] = colorNormalByMode[i].as<uint32_t>();
                config.ledOptions.colorNormalByMode_count++;
            }
        }
        if (colorPressedByMode.size() > 0)
        {
            config.ledOptions.colorPressedByMode_count = 0;
            for (uint32_t i = 0; i < 7 && i < (uint32_t)colorPressedByMode.size(); i++)
            {
                config.ledOptions.colorPressedByMode[i] = colorPressedByMode[i].as<uint32_t>();
                config.ledOptions.colorPressedByMode_count++;
            }
        }
        // Per-key colors for custom mode. The UI always sends the full array
        // once edited; an empty/absent array uses the Custom-mode fallback.
        JsonArray ledNormalColors = led["ledNormalColors"];
        JsonArray ledPressedColors = led["ledPressedColors"];
        for (Pin_t pin = 0; pin < (Pin_t)MAX_KEYS && pin < (Pin_t)ledNormalColors.size(); pin++)
            keyMapping.ledNormalColors[pin] = ledNormalColors[pin];
        keyMapping.ledNormalColors_count = ledNormalColors.size() > MAX_KEYS
            ? MAX_KEYS : ledNormalColors.size();
        for (Pin_t pin = 0; pin < (Pin_t)MAX_KEYS && pin < (Pin_t)ledPressedColors.size(); pin++)
            keyMapping.ledPressedColors[pin] = ledPressedColors[pin];
        keyMapping.ledPressedColors_count = ledPressedColors.size() > MAX_KEYS
            ? MAX_KEYS : ledPressedColors.size();
        // The LED timeout is a global (non-profile) LED option; clamp to the
        // 0-600s range accepted by the web UI.
        if (led["ledTimeout"].is<int>())
        {
            uint32_t timeout = led["ledTimeout"].as<uint32_t>();
            config.ledOptions.ledTimeout = timeout > 600 ? 600 : timeout;
        }
        // The status LED toggle is a global (non-profile) LED option.
        if (led["statusLedEnabled"].is<bool>())
            config.ledOptions.statusLedEnabled = led["statusLedEnabled"].as<bool>() ? 1 : 0;
        // Status LED minimum brightness (0-255): the "device is powered" floor.
        if (led["statusLedBrightnessMinimum"].is<int>())
        {
            uint32_t min = led["statusLedBrightnessMinimum"].as<uint32_t>();
            config.ledOptions.statusLedBrightnessMinimum = min > 255 ? 255 : min;
        }
        // Status LED brightness cap (0-255): runtime override of the board define.
        if (led["statusLedBrightnessMaximum"].is<int>())
        {
            uint32_t max = led["statusLedBrightnessMaximum"].as<uint32_t>();
            config.ledOptions.statusLedBrightnessMaximum = max > 255 ? 255 : max;
        }
    }

    // Display options (SSD1306 over I2C). The I2C block/pins, the enable flag and
    // the shipped layout (buttonLayout/orientation/splashMode) are board-fixed
    // and not editable here; the rest is user config.
    JsonObject display = doc["display"];
    if (!display.isNull())
    {
        DisplayOptions& d = Storage::getInstance().getDisplayOptions();
        if (display["size"].is<int>())
        {
            uint32_t size = display["size"].as<uint32_t>();
            d.size = (size == 2 || size == 3) ? size : 3;
        }
        if (display["flip"].is<int>())
            d.flip = display["flip"].as<uint32_t>() % 4;
        if (display["invert"].is<bool>())
            d.invert = display["invert"].as<bool>();
        // buttonLayout / orientation / splashMode are board-fixed (ships with
        // the board config) and are not editable here.
        if (display["splashDuration"].is<int>())
        {
            uint32_t dur = display["splashDuration"].as<uint32_t>();
            d.splashDuration = dur > 60 ? 60 : dur; // seconds
        }
        if (display["displaySaverTimeout"].is<int>())
        {
            uint32_t t = display["displaySaverTimeout"].as<uint32_t>();
            d.displaySaverTimeout = t > 3600 ? 3600 : t; // seconds
        }
        if (display["displaySaverMode"].is<int>())
        {
            int32_t m = display["displaySaverMode"].as<int>();
            if (m >= DISPLAY_SAVER_DISPLAY_OFF && m <= DISPLAY_SAVER_STARS)
                d.displaySaverMode = (DisplaySaverMode)m;
        }
        if (display["inputHistoryEnabled"].is<bool>())
            d.inputHistoryEnabled = display["inputHistoryEnabled"].as<bool>();
        if (display["inputHistoryTimeout"].is<int>())
        {
            uint32_t t = display["inputHistoryTimeout"].as<uint32_t>();
            d.inputHistoryTimeout = t > 300 ? 300 : t;
        }
        if (display["menuUpPin"].is<int>())
            d.menuUpPin = display["menuUpPin"].as<int>();
        if (display["menuDownPin"].is<int>())
            d.menuDownPin = display["menuDownPin"].as<int>();
        if (display["menuLeftPin"].is<int>())
            d.menuLeftPin = display["menuLeftPin"].as<int>();
        if (display["menuRightPin"].is<int>())
            d.menuRightPin = display["menuRightPin"].as<int>();
        if (display["menuSelectPin"].is<int>())
            d.menuSelectPin = display["menuSelectPin"].as<int>();
        if (display["menuBackPin"].is<int>())
            d.menuBackPin = display["menuBackPin"].as<int>();
    }

    if (doc["activeProfile"].is<int>())
    {
        uint32_t activeProfile = doc["activeProfile"].as<uint32_t>();
        if (activeProfile < 4)
            Storage::getInstance().setActiveProfile(activeProfile);
    }

    // Refresh the working top-level fields so the board reflects the active
    // profile (idempotent; only the active profile lands in the working copy).
    Storage::getInstance().applyActiveProfile();

    // Persist only; the board stays in web config mode until a reboot is requested.
    Storage::getInstance().save(true);

    return serialize_json(doc);
}

std::string setLedPreview()
{
    DynamicJsonDocument doc = get_post_data();

    // Static (not on the 4KB core-0 stack): the per-key color arrays make
    // LedPreview ~1KB, and this handler runs on the deep lwIP httpd call path.
    static LedPreview preview;
    std::memset(&preview, 0, sizeof(preview));
    preview.statusLedEnabled = LED_PREVIEW_STATUS_UNSET;
    preview.statusLedBrightnessMinimum = LED_PREVIEW_MIN_UNSET;
    preview.statusLedBrightnessMaximum = LED_PREVIEW_MAX_UNSET;
    preview.statusLedColor = LED_PREVIEW_STATUS_COLOR_UNSET;
    JsonObject led = doc["led"];
    if (!led.isNull())
    {
        preview.ledMode = led["ledMode"] | 0;
        JsonArray ledSpeeds = led["ledSpeeds"];
        for (uint32_t i = 0; i < 7 && i < (uint32_t)ledSpeeds.size(); i++)
        {
            uint32_t sp = ledSpeeds[i].as<uint32_t>();
            preview.ledSpeed[i] = sp > 100 ? 100 : sp;
            preview.ledSpeedCount++;
        }
        preview.brightnessByModeCount = 0;
        JsonArray brightnessByMode = led["brightnessByMode"];
        for (uint32_t i = 0; i < 7 && i < (uint32_t)brightnessByMode.size(); i++)
        {
            uint32_t b = brightnessByMode[i].as<uint32_t>();
            preview.brightnessByMode[i] = b > 255 ? 255 : b;
            preview.brightnessByModeCount++;
        }
        JsonArray colorNormalByMode = led["colorNormalByMode"];
        JsonArray colorPressedByMode = led["colorPressedByMode"];
        for (uint32_t i = 0; i < 7 && i < (uint32_t)colorNormalByMode.size(); i++)
        {
            preview.colorNormalByMode[i] = colorNormalByMode[i].as<uint32_t>();
            preview.colorPressedByMode[i] = colorPressedByMode[i].as<uint32_t>();
            preview.colorCount++;
        }
        if (led["ledTimeout"].is<int>())
        {
            uint32_t timeout = led["ledTimeout"].as<uint32_t>();
            preview.ledTimeout = timeout > 600 ? 600 : timeout;
        }
        if (led["statusLedEnabled"].is<bool>())
            preview.statusLedEnabled = led["statusLedEnabled"].as<bool>() ? 1 : 0;
        if (led["statusLedBrightnessMinimum"].is<int>())
        {
            uint32_t min = led["statusLedBrightnessMinimum"].as<uint32_t>();
            preview.statusLedBrightnessMinimum = min > 255 ? 255 : min;
        }
        if (led["statusLedBrightnessMaximum"].is<int>())
        {
            uint32_t max = led["statusLedBrightnessMaximum"].as<uint32_t>();
            preview.statusLedBrightnessMaximum = max > 255 ? 255 : max;
        }
        // Per-key colors for custom mode (0 or an empty array uses the global
        // fallback).
        JsonArray normalColors = led["ledNormalColors"];
        JsonArray pressedColors = led["ledPressedColors"];
        preview.ledNormalColorCount = (uint32_t)normalColors.size();
        preview.ledPressedColorCount = (uint32_t)pressedColors.size();
        for (uint32_t i = 0; i < MAX_KEYS; i++)
        {
            if (i < (uint32_t)normalColors.size())
                preview.ledNormalColors[i] = normalColors[i];
            if (i < (uint32_t)pressedColors.size())
                preview.ledPressedColors[i] = pressedColors[i];
        }
        Storage::getInstance().publishLedPreview(preview);
    }

    return serialize_json(doc);
}

std::string getUsedPins()
{
    DynamicJsonDocument doc(LWIP_HTTPD_JSON_SMALL_SIZE);
    const Config& config = Storage::getInstance().getConfig();
    const KeyMapping& keyMapping = Storage::getInstance().getKeyMapping();
    auto usedPins = doc.createNestedArray("usedPins");
    const uint32_t keyCount = Storage::getInstance().getKeyCount();
    for (Pin_t pin = 0; pin < (Pin_t)keyCount; pin++)
    {
        const bool hasKey = pin < (Pin_t)keyMapping.keycodes_count && keyMapping.keycodes[pin] != 0;
        const bool hasMacro = pin < (Pin_t)config.macroIndices_count && config.macroIndices[pin] != 0;
        if (hasKey || hasMacro)
            usedPins.add(pin);
    }
    return serialize_json(doc);
}

std::string getPinState()
{
    DynamicJsonDocument doc(LWIP_HTTPD_JSON_SMALL_SIZE);

    // In matrix mode keys live at row/column intersections, so scan the matrix.
    // Otherwise touch pads are PIO-driven, so gpio_get_all() reports their
    // floating discharge level; read them through the touch driver instead.
    KeyMask newState;
    if (Storage::getInstance().isMatrixMode())
    {
        newState = matrixScanKeys();
    }
    else
    {
        const GpioMask touchPinMask = Storage::getInstance().getTouchPinMask();
        newState = fromGpioMask(~gpio_get_all() & ~touchPinMask);
        newState |= fromGpioMask(TouchGpio::getInstance().scan());
    }
    JsonArray heldPins = doc.createNestedArray("heldPins");
    const uint32_t keyCount = Storage::getInstance().getKeyCount();
    for (uint32_t pin = 0; pin < keyCount; pin++) {
        if (newState.test(pin)) {
            heldPins.add(pin);
        }
    }

    // Live touch-ring contact point, for the board view's pressed-position
    // marker. Mirrors the long-poll path (pinStateJson()).
    const RingState& ring = TouchRing::getInstance().getState();
    doc["ringActive"] = ring.active;
    doc["ringAngle"] = ring.active ? (int)ring.angleDeg : 0;
    doc["ringMagnitude"] = ring.active ? (int)(ring.magnitude * 100.0f) : 0;

    return serialize_json(doc);
}

std::string getFirmwareVersion()
{
    DynamicJsonDocument doc(LWIP_HTTPD_JSON_SMALL_SIZE);
    doc["firmwareVersion"] = MP2040VERSION;
    doc["gitCommit"] = MP2040BUILD;
    doc["boardLabel"] = BOARD_CONFIG_LABEL;
    // Compile year from __DATE__ ("Mmm dd yyyy"): lets the web config show when
    // the firmware was built rather than the board's current date.
    doc["buildYear"] = __DATE__ + 7;
    return serialize_json(doc);
}

std::string resetSettings()
{
    Storage::getInstance().ResetSettings();
    DynamicJsonDocument doc(LWIP_HTTPD_JSON_SMALL_SIZE);
    doc["success"] = true;
    return serialize_json(doc);
}

std::string reboot()
{
    DynamicJsonDocument doc = get_post_data();
    doc["success"] = true;
    // We need to wait for a bit before we actually reboot to leave the webclient some time to receive the response
    rebootDelayTimeout = make_timeout_time_ms(rebootDelayMs);
    int bootMode = doc["bootMode"] | 0;
    switch (bootMode) {
        case 1:
            rebootMode = System::BootMode::WEBCONFIG;
            break;
        case 2:
            rebootMode = System::BootMode::USB;
            break;
        default:
            rebootMode = System::BootMode::GAMEPAD;
    }
    return serialize_json(doc);
}

typedef std::string (*HandlerFuncPtr)();
static const std::pair<const char*, HandlerFuncPtr> handlerFuncs[] =
{
    { "/api/getOptions", getOptions },
    { "/api/setOptions", setOptions },
    { "/api/setLedPreview", setLedPreview },
    { "/api/getUsedPins", getUsedPins },
    { "/api/getPinState", getPinState },
    { "/api/getFirmwareVersion", getFirmwareVersion },
    { "/api/resetSettings", resetSettings },
    { "/api/reboot", reboot },
};

// LWIP callback on HTTP POST to validate the URI
err_t httpd_post_begin(void *connection, const char *uri, const char *http_request,
                       uint16_t http_request_len, int content_len, char *response_uri,
                       uint16_t response_uri_len, uint8_t *post_auto_wnd)
{
    LWIP_UNUSED_ARG(http_request);
    LWIP_UNUSED_ARG(http_request_len);
    LWIP_UNUSED_ARG(content_len);
    LWIP_UNUSED_ARG(response_uri);
    LWIP_UNUSED_ARG(response_uri_len);
    LWIP_UNUSED_ARG(post_auto_wnd);

    if (!uri || strncmp(uri, "/api", 4) != 0) {
        return ERR_ARG;
    }

    http_post_uri = uri;
    http_post_payload_len = 0;
    memset(http_post_payload, 0, LWIP_HTTPD_POST_MAX_PAYLOAD_LEN);
    return ERR_OK;
}

// LWIP callback on HTTP POST to for receiving payload
err_t httpd_post_receive_data(void *connection, struct pbuf *p)
{
    LWIP_UNUSED_ARG(connection);

    // Cache the received data to http_post_payload. httpd passes ownership of
    // the pbuf to this callback ("pbuf is passed to the application, don't
    // free it!" in httpd.c), so keep the chain head and free the whole chain
    // on the way out.
    struct pbuf *head = p;
    while (p != NULL)
    {
        if (http_post_payload_len + p->len <= LWIP_HTTPD_POST_MAX_PAYLOAD_LEN)
        {
            MEMCPY(http_post_payload + http_post_payload_len, p->payload, p->len);
            http_post_payload_len += p->len;
        }
        else // Buffer overflow
        {
            http_post_payload_len = 0xffff;
            break;
        }

        p = p->next;
    }

    // Release the pbuf chain (owning the payload leaks pbufs otherwise).
    pbuf_free(head);

    // If the buffer overflows, error out
    if (http_post_payload_len == 0xffff) {
        return ERR_BUF;
    }

    return ERR_OK;
}

// LWIP callback to set the HTTP POST response_uri, which can then be looked up via the fs_custom callbacks
void httpd_post_finished(void *connection, char *response_uri, uint16_t response_uri_len)
{
    LWIP_UNUSED_ARG(connection);

    if (http_post_payload_len != 0xffff) {
        strncpy(response_uri, http_post_uri.c_str(), response_uri_len);
        response_uri[response_uri_len - 1] = '\0';
    }
}

// ---- long-poll helpers --------------------------------------------------

static KeyMask readKeyState()
{
    return Storage::getInstance().keyState;
}

// JSON suffix describing the touch ring's live contact point, appended to the
// long-poll body after heldPins. The angle is floored to an integer degree so
// the change-detection in deliverPinState() can compare snapshots cheaply.
static std::string ringStateJson()
{
    const RingState& ring = TouchRing::getInstance().getState();
    const int angle = ring.active ? (int)ring.angleDeg : 0;
    // Magnitude (0..1) as a 0..100 integer percent for a compact payload.
    const int magnitude = ring.active ? (int)(ring.magnitude * 100.0f) : 0;
    std::string json = ",\"ringActive\":";
    json += ring.active ? '1' : '0';
    json += ",\"ringAngle\":";
    json += std::to_string(angle);
    json += ",\"ringMagnitude\":";
    json += std::to_string(magnitude);
    return json;
}

static std::string pinStateJson(const KeyMask& state)
{
    std::string json = "{\"heldPins\":[";
    bool first = true;
    const uint32_t keyCount = Storage::getInstance().getKeyCount();
    for (uint32_t pin = 0; pin < keyCount; pin++)
    {
        if (state.test(pin))
        {
            if (!first)
                json += ',';
            json += std::to_string(pin);
            first = false;
        }
    }
    json += "]" + ringStateJson() + "}";
    return json;
}

static int fillPinStateResponse(PinStateFile *ctx, const KeyMask& state)
{
    const std::string body = pinStateJson(state);
    int n = snprintf(ctx->data, sizeof(ctx->data),
        "HTTP/1.0 200 OK\r\n"
        "Server: MP2040 " MP2040VERSION "\r\n"
        "Content-Type: application/json\r\n"
        "Access-Control-Allow-Origin: *\r\n"
        "Content-Length: %d\r\n"
        "\r\n"
        "%s",
        (int)body.size(), body.c_str());
    return (n > 0 && n < (int)sizeof(ctx->data)) ? n : 0;
}

// Fill every parked request's file with the current state and let httpd send.
// The callback (httpd's http_continue) resumes the parked connection.
static void deliverToParked(const KeyMask& state)
{
    for (int i = 0; i < MAX_PENDING_PIN_STATE; i++)
    {
        PinStateFile *ctx = pendingPinState[i];
        if (ctx == NULL)
            continue;
        pendingPinState[i] = NULL;

        int len = fillPinStateResponse(ctx, state);
        if (len <= 0)
        {
            // Detach from the file so fs_close_custom won't free it again.
            ctx->file->pextension = NULL;
            mem_free(ctx);
            continue;
        }
        ctx->file->data = ctx->data;
        ctx->file->len = len;
        ctx->file->index = 0;
        ctx->ready = true;
        if (ctx->callback)
            ctx->callback(ctx->callbackArg);
        // ctx is freed by fs_close_custom once httpd finishes reading the file.
    }
}

// Snapshot the delivered ring state. Called whenever a response is actually
// sent so a later client that sees no further change can park again.
static void recordRingDelivery()
{
    const RingState& ring = TouchRing::getInstance().getState();
    lastDeliveredRingActive = ring.active;
    lastDeliveredRingAngle = ring.active ? (int)ring.angleDeg : 0;
    lastDeliveredRingMagnitude = ring.active ? (int)(ring.magnitude * 100.0f) : 0;
    lastRingDeliveryTime = get_absolute_time();
}

// True if the ring's contact point has moved since the last delivery. Ring
// updates are throttled to RING_DELIVERY_MIN_INTERVAL_MS so a sliding finger
// doesn't flood lwIP / the client; key presses are never throttled and are
// checked separately by the callers.
static bool ringStateChanged()
{
    const RingState& ring = TouchRing::getInstance().getState();
    const bool active = ring.active;
    const int angle = active ? (int)ring.angleDeg : 0;
    const int magnitude = active ? (int)(ring.magnitude * 100.0f) : 0;
    if (active == lastDeliveredRingActive &&
        angle == lastDeliveredRingAngle &&
        magnitude == lastDeliveredRingMagnitude)
        return false;
    if (lastDeliveredRingAngle < 0)
        return true; // no snapshot yet: always answer a first client
    if (is_nil_time(lastRingDeliveryTime))
        return true;
    const uint64_t elapsedUs = absolute_time_diff_us(lastRingDeliveryTime, get_absolute_time());
    return elapsedUs / 1000 >= RING_DELIVERY_MIN_INTERVAL_MS;
}

// Answer parked getPinState requests when the key state or ring position
// changes.
static void deliverPinState()
{
    const KeyMask state = readKeyState();
    if (hasDeliveredPinState && state == lastDeliveredPinState && !ringStateChanged())
        return;

    bool hasParked = false;
    for (int i = 0; i < MAX_PENDING_PIN_STATE; i++)
    {
        if (pendingPinState[i] != NULL)
        {
            hasParked = true;
            break;
        }
    }
    if (!hasParked)
        return; // keep lastDelivered stale so the next client gets a snapshot

    deliverToParked(state);
    lastDeliveredPinState = state;
    hasDeliveredPinState = true;
    recordRingDelivery();
}

// Open a /api/getPinState request. Normally park it until the key state or
// ring position changes; answer immediately if there's an undelivered change
// or all park slots are taken.
static int openPinState(struct fs_file *file)
{
    const KeyMask state = readKeyState();

    if (!hasDeliveredPinState || state != lastDeliveredPinState || ringStateChanged())
    {
        deliverToParked(state); // don't leave parked clients on a stale change
        lastDeliveredPinState = state;
        hasDeliveredPinState = true;
        recordRingDelivery();
        return set_file_data(file, DataAndStatusCode(std::move(pinStateJson(state)), HttpStatusCode::_200));
    }

    PinStateFile *ctx = (PinStateFile *)mem_malloc(sizeof(PinStateFile));
    if (ctx == NULL)
        return 0;
    ctx->file = file;
    ctx->callback = NULL;
    ctx->callbackArg = NULL;
    ctx->ready = false;
    ctx->data[0] = '\0';

    for (int i = 0; i < MAX_PENDING_PIN_STATE; i++)
    {
        if (pendingPinState[i] == NULL)
        {
            pendingPinState[i] = ctx;
            // httpd sees data==NULL / len==0: fs_is_file_ready parks the
            // connection before any EOF check, so nothing is sent yet. On
            // delivery we fill data/len/index and httpd resumes reading.
            file->data = NULL;
            file->len = 0;
            file->index = 0;
            file->pextension = ctx;
            return 1;
        }
    }

    mem_free(ctx);
    return set_file_data(file, DataAndStatusCode(std::move(pinStateJson(state)), HttpStatusCode::_200));
}

int fs_open_custom(struct fs_file *file, const char *name)
{
    // The web UI is a single HTML file routed client-side. Serve index.html
    // for the /layout and /settings pages so deep links and refreshes work;
    // mirror what fs_open does for a real fsdata entry.
    if (strcmp(name, "/layout") == 0 || strcmp(name, "/settings") == 0)
    {
        file->data = (const char *)file__index_html->data;
        file->len = file__index_html->len;
        file->index = file__index_html->len;
        file->pextension = NULL;
        file->http_header_included = file__index_html->http_header_included;
        return 1;
    }

    for (const auto& handlerFunc : handlerFuncs)
    {
        if (strcmp(handlerFunc.first, name) == 0)
        {
            if (strcmp(handlerFunc.first, "/api/getPinState") == 0)
                return openPinState(file);
            return set_file_data(file, handlerFunc.second());
        }
    }

    return 0;
}

// lwIP httpd asks whether a custom file can be read yet (async read). Every
// file except a parked getPinState request is always ready.
u8_t fs_canread_custom(struct fs_file *file)
{
    PinStateFile *ctx = (PinStateFile *)file->pextension;
    if (ctx == NULL)
        return 1;
    return ctx->ready ? 1 : 0;
}

// lwIP httpd wants to be woken up when the file becomes readable: remember the
// resume callback. Returns 1 to signal the read is delayed.
u8_t fs_wait_read_custom(struct fs_file *file, fs_wait_cb callback_fn, void *callback_arg)
{
    PinStateFile *ctx = (PinStateFile *)file->pextension;
    if (ctx == NULL)
        return 0;
    ctx->callback = callback_fn;
    ctx->callbackArg = callback_arg;
    return 1;
}

void fs_close_custom(struct fs_file *file)
{
    if (file && file->is_custom_file && file->pextension)
    {
        for (int i = 0; i < MAX_PENDING_PIN_STATE; i++)
        {
            if (pendingPinState[i] == file->pextension)
            {
                pendingPinState[i] = NULL;
                break;
            }
        }
        mem_free(file->pextension);
        file->pextension = NULL;
    }
}

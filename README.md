<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/mp2040-logo.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/mp2040-logo-light.svg">
    <img alt="Logo" src="assets/mp2040-logo-light.svg" width="300px">
  </picture>
</p>

<p align="center">
	<a href="https://github.com/thnikk/GP2040-th">
		<img alt="Fork Badge" src="assets/fork-label.svg" width="150px">
	</a>
</p>

![Web Config](assets/web-config.png)

Firmware for RP2040-based keypads. This is a replacement for the old
[Unified 2022](https://github.com/thnikk/unified-2022) firmware, utilizing
the advantages of [GP2040-th](https://github.com/thnikk/GP2040-th) like
the RNDIS web server and removing unnecessary features.
The intention is to have a more stripped down and stable base
to work with and focus on usability over runtime board configuration.

## Supported Boards

All boards use an RP2040 or RP2350 microcontroller. Existing boards using the SAMD21 are __NOT__ compatible.

<!-- SUPPORTED-BOARDS:START -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/supported-boards.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/supported-boards-light.svg">
  <img alt="Supported boards" src="assets/supported-boards-light.svg">
</picture>
<!-- SUPPORTED-BOARDS:END -->

## Flashing

Download the latest `.uf2` for your board from the
[releases page](https://github.com/thnikk/MP2040/releases).

To flash:

1. Hold the **BOOTSEL** button on the keypad (or double-tap reset) and plug it in.
2. The keypad appears as a USB drive named `RPI-RP2`.
3. Drag the `.uf2` file onto the drive. The keypad reboots with the new firmware.

## Web Config

Hold the first key while powering on to open the web config; hold the second
key to enter the bootloader. The device appears as a network adapter and
serves the configurator at `http://192.168.7.1`, where you can remap keys, set
up macros, and adjust LED colors. Boards with a display show
`CFG at 192.168.7.1` on the bottom row while the config is active.

No keypad handy? Try the configurator at
[demo.thnikk.moe](https://demo.thnikk.moe) — it runs the same web UI against
example board data.

## Input Modes

MP2040 currently supports the following input modes:

- **Keyboard**: Full NKRO HID report (default)
- **MIDI**: Send MIDI notes on a configured channel with global and per-key velocities
- **XInput**: Presents as an Xbox 360 controller (PC)
- **XBOne**: Presents as an Xbox One controller (PC, supports USB CDC and capture button)
- **Switch Pro**: Emulates a Pro Controller (Nintendo hardware)
- **PS3**: Presents as a PS3 controller
- **PS4**: Presents as a PS4 controller (supports auth-dongle passthrough over the USB host port where available; otherwise unauthenticated with no timeout on PC and ~8-minute timeout on console)
- **PS5**: Presents as a PS4 arcade stick for PS5 backward compatibility (same auth note as PS4)

## Key Scanning

How the board reads the keys:

- **Direct GPIO**: Each key is wired directly to a GPIO pin
- **Matrix**: Keys are wired to grids of rows and columns
- **Capacitive Touch**: Each key is a capacitive touch pad
- **Touch Ring**: 4 pad touch ring

## Fonts and Icons

The ScreenPad on-screen labels use Nunito (SIL Open Font License). Its icon
picker uses Font Awesome Free solid icons (icons CC BY 4.0, font SIL OFL).
License texts are in `assets/licenses/`.

## Development

Build the firmware:

```sh
python3 docker-build.py -b 2k
```

Output: `build/MP2040_<version>_<sha>_<Board>.uf2`. `docker-build.py` flags:
`-b <Board>`, `-c` clean, `-v` verbose, `-f` flash to board, `-n` nuke first,
`-p <path>` flash mount, `-w` auto-boot to web config after flashing.

Run the web config mock server:

```sh
./web-config.py
```

`web-config.py` runs `npm install` if needed, then serves the configurator at
`http://localhost:3000`. Flags: `-b <Board>`, `-u <version>` (fake update),
`-p <port>`, `--dev-board` (proxy to a real board).

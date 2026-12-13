# MP2040 SVG 3D renderer

Vendored copy of the board-preview renderer from `~/Development/Python/svg-render`
(no external package). It turns a flat `configs/<Board>/board.svg` into a simple
extruded product render: case, tapered switches, keycaps, display glass, round
posts and touch pads. See the `svg2render.py` docstring for the full model.

Requirements: `numpy` and `Pillow` (`python3 -m pip install numpy pillow`).

## Board previews

Each board's landing-page render is committed next to its drawing as
`configs/<Board>/preview-light.webp` and `preview-dark.webp`. Both the firmware
and the public demo use that same pair:

- `CMakeLists.txt` passes the active board's two files to
  `tools/makefsdata.py`, which embeds them as `/board-preview-light.webp` and
  `/board-preview-dark.webp` (the landing hero swaps them with the theme).
- `tools/demo/build.mjs` copies them into the Pages build for the carousel.

They are 800 px wide, transparent, 8-bit WebP. Lossless keeps the flat-shaded
edges pixel-identical to the PNG the renderer emits; a board pair is 4-60 KB.
Regenerate after changing a `board.svg`:

```bash
# light
python3 tools/svg-render/render_boards.py configs \
  --per-board --out-name preview-light --ext webp \
  --bg transparent --size 800xauto --jobs 4 -- \
  --lossless --elev 60 --azim 0 \
  --case-height 10 --switch-size 14 --switch-height 4 --switch-top 11.5 \
  --keycap-size 16.4 --keycap-top 13.71 --keycap-height 5 --keycap-lip 1.3 \
  --shadow 0.12 --ss 2

# dark (all-dark board)
python3 tools/svg-render/render_boards.py configs \
  --per-board --out-name preview-dark --ext webp \
  --bg transparent --size 800xauto --jobs 4 -- \
  --lossless --elev 60 --azim 0 \
  --case-height 10 --switch-size 14 --switch-height 4 --switch-top 11.5 \
  --keycap-size 16.4 --keycap-top 13.71 --keycap-height 5 --keycap-lip 1.3 \
  --case-color '#3b4252' --cap-color '#5e6a7d' --dark-color '#0b0d12' \
  --shadow 0.12 --shadow-color '#000000' --ss 2
```

The CI demo workflow runs the same commands, so a deployed demo always matches
the checked-out configs. Pass `--ext png` (drop `--lossless`) to get PNGs, and
`--quality`/`--lossless` on `svg2render.py` controls WebP encoding.

## Single board

`python3 tools/svg-render/svg2render.py configs/<Board>/board.svg -o out.webp --lossless`

Append `--elev`, `--azim` and a palette (`--case-color`, `--cap-color`,
`--dark-color`, `--shadow-color`) to match the committed previews.

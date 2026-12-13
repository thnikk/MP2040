# MP2040 SVG 3D renderer

Vendored copy of the board-preview renderer from `~/Development/Python/svg-render`
(no external package). It turns a flat `configs/<Board>/board.svg` into a simple
extruded product render: case, tapered switches, keycaps, display glass, round
posts and touch pads. See the `svg2render.py` docstring for the full model.

Requirements: `numpy` and `Pillow` (`python3 -m pip install numpy pillow`).

## Demo previews

The public demo uses two palettes, both generated into `tools/demo/3d/` and copied
into the Pages build by `tools/demo/build.mjs`:

```bash
# light
python3 tools/svg-render/render_boards.py configs \
  -o tools/demo/3d/light --bg transparent --size 800xauto --jobs 4 -- \
  --elev 60 --azim 0 \
  --case-height 10 --switch-size 14 --switch-height 4 --switch-top 11.5 \
  --keycap-size 16.4 --keycap-top 13.71 --keycap-height 5 --keycap-lip 1.3 \
  --shadow 0.12 --ss 2

# dark (all-dark board)
python3 tools/svg-render/render_boards.py configs \
  -o tools/demo/3d/dark --bg transparent --size 800xauto --jobs 4 -- \
  --elev 60 --azim 0 \
  --case-height 10 --switch-size 14 --switch-height 4 --switch-top 11.5 \
  --keycap-size 16.4 --keycap-top 13.71 --keycap-height 5 --keycap-lip 1.3 \
  --case-color '#3b4252' --cap-color '#5e6a7d' --dark-color '#0b0d12' \
  --shadow 0.12 --shadow-color '#000000' --ss 2
```

The CI demo workflow runs the same commands, so a deployed demo is always
generated from the checked-out configs. Nothing here is copied into `www/`, so
`tools/makefsdata.py` never embeds these images into the firmware.

## Single board

`python3 tools/svg-render/svg2render.py configs/<Board>/board.svg -o out.png`

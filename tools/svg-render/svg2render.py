#!/usr/bin/env python3
"""Turn a flat SVG board drawing into a simple 3D render.

The SVG is treated as a manufacturing drawing of a keyboard / macropad: the
outline is the case, the rounded squares are switch cutouts, the circles are
round features and the screen is a panel.  Each is extruded into a simple
solid and drawn with a small software z-buffer renderer (numpy + Pillow only).

How shapes are recognised
-------------------------
Elements are classified by their Inkscape label (or id), then by geometry:

  case    label ``case`` (falls back to the largest closed shape)
  screen  label containing ``oled`` / ``display`` / ``screen``, but only if
          the board actually has one: the ``BoardConfig.h`` next to the SVG is
          checked for ``HAS_I2C_DISPLAY`` (variants often share a symlinked
          drawing, so the drawing alone cannot tell).  ``--screen on|off``
          overrides that, ``--config`` points at another header.
  switch  rounded, near-square rects (Cherry MX style cutouts)
  post    circles / ellipses (seen as round holes with a centre post)
  pad     in touch mode: rounded/square rects, circles, and annuli

Anything whose label or id contains ``led`` / ``logo`` / ``diode`` is skipped,
as are hidden layers (``display:none``).  Sub-pixel detail elements such as
silk-screen logos are normally hidden or named accordingly anyway.

What it builds (all sizes are flags, defaults in brackets)
----------------------------------------------------------
  case    the outline, extruded --case-height tall [10 mm], with a
          --chamfer 45-degree bevel on its top edge [0.5 mm]
  switch  a tapered block rising out of every cutout, --switch-size at the
          deck narrowing to --switch-top over --switch-height [14 -> 11.5 mm
          over 4 mm], with rounded corners like the cutout
  keycap  a rounded frustum on top: --keycap-size -> --keycap-top over
          --keycap-height, with a straight lip at the bottom [16.4 -> 13.71 mm,
          a 20 degree draft on the 3.7 mm taper above the 1.3 mm lip]
  screen  a black panel sitting --recess deep in its own recess [1 mm]
  round holes
          counter-bored --recess deep with a --post-diameter post standing
          --post-height proud of the deck [1 mm, 3 mm, 2 mm]

The image is a normal PNG with a gradient background; ``--bg transparent``
writes an RGBA cut-out instead (the ground shadow is then off unless you ask
for one with ``--shadow``).

Touch boards (``--mode touch``, auto-detected from ``TOUCH_GPxx`` in the config)
--------------------------------------------------------------------------
  pads    no switches or keycaps: every pad is a --recess deep pocket with a
          thin black PCB plate at the bottom [1 mm, 0.3 mm], and the pocket
          rims get their own --hole-chamfer bevel [0.5 mm]
  ring    an annular pad keeps its centre as case material, so the ring reads
          as a ring rather than a disc
  silk    a closed shape sitting on a pad (the BeatBoard's beatball) is a flat
          --silk-color graphic, i.e. printed silkscreen, not a modelled ball

Display boards (``--mode display``, auto-detected from ``MATRIX_TOUCH_KEYPAD``)
------------------------------------------------------------------------------
  glass   a sheet of glass resting on top of the case: --glass-height thick,
          set --glass-inset in from the edge, rim chamfered, and shaded glossy
          with a soft reflection across it
  screen  the drawing's display shapes are graphics under that glass, not
          cut-outs: the display area is a faintly lighter panel, the cells and
          the status bar are slightly lighter rounded shapes on top of it

Real-world size comes from the switch cutouts: by default each cutout is
assumed to be 14 mm square, which fixes the mm-per-unit scale of the drawing
(override with ``--scale``).  All vertical features are prisms, so the case is
simply built as a stack of extruded cross-sections - no mesh booleans needed.

Usage:
    ./svg2render.py board.svg -o board.png
    ./svg2render.py board.svg --elev 60 --azim 20 --case-height 10
    ./svg2render.py board.svg --size 2400x1400 --ss 3
    ./svg2render.py board.svg --bg transparent        # RGBA cut-out
    ./svg2render.py board.svg --mode display --size 1000xauto
    ./render_boards.py <configs-dir>      # a whole folder, in parallel
    ./render-all.sh <configs-dir>         # the same, with env-var defaults
"""

import argparse
import math
import re
import sys
from pathlib import Path
from xml.etree import ElementTree as ET

import numpy as np
from PIL import Image, ImageDraw

# --------------------------------------------------------------------------
# SVG reading
# --------------------------------------------------------------------------

_SHAPES = {"rect", "circle", "ellipse", "polygon", "polyline", "path"}
_CONTAINERS = {"g", "a", "svg"}
_NUMBER = r"[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?"
_TRANSFORM_RE = re.compile(r"([A-Za-z]+)\s*\(([^)]*)\)")
_PATH_TOKEN_RE = re.compile(r"[MmLlHhVvCcSsQqTtAaZz]" + "|" + _NUMBER)
_PATH_ARGS = {"M": 2, "L": 2, "H": 1, "V": 1, "C": 6, "S": 4,
              "Q": 4, "T": 2, "A": 7}


def tag(el):
    return el.tag.rsplit("}", 1)[-1]


def style_dict(el):
    out = {}
    for part in (el.get("style") or "").split(";"):
        if ":" in part:
            key, _, value = part.partition(":")
            out[key.strip().lower()] = value.strip()
    for key in ("display", "fill", "visibility"):
        if el.get(key) is not None:
            out.setdefault(key, el.get(key))
    return out


def parse_transform(text):
    """Parse an SVG transform list into a 3x3 affine matrix."""
    mat = np.eye(3)
    if not text:
        return mat
    for name, raw in _TRANSFORM_RE.findall(text):
        vals = [float(v) for v in re.findall(_NUMBER, raw)]
        step = np.eye(3)
        if name == "matrix" and len(vals) == 6:
            a, b, c, d, e, f = vals
            step = np.array([[a, c, e], [b, d, f], [0.0, 0.0, 1.0]])
        elif name == "translate" and vals:
            step[0, 2] = vals[0]
            step[1, 2] = vals[1] if len(vals) > 1 else 0.0
        elif name == "scale" and vals:
            step[0, 0] = vals[0]
            step[1, 1] = vals[1] if len(vals) > 1 else vals[0]
        elif name == "rotate" and vals:
            a = math.radians(vals[0])
            cos, sin = math.cos(a), math.sin(a)
            step[:2, :2] = [[cos, -sin], [sin, cos]]
            if len(vals) >= 3:  # rotate about a point
                cx, cy = vals[1], vals[2]
                back = np.eye(3)
                back[0, 2], back[1, 2] = cx, cy
                fwd = np.eye(3)
                fwd[0, 2], fwd[1, 2] = -cx, -cy
                step = back @ step @ fwd
        elif name == "skewX" and vals:
            step[0, 1] = math.tan(math.radians(vals[0]))
        elif name == "skewY" and vals:
            step[1, 0] = math.tan(math.radians(vals[0]))
        mat = mat @ step
    return mat


def ellipse_ring(cx, cy, rx, ry, n=64):
    a = np.linspace(0.0, 2.0 * math.pi, n, endpoint=False)
    return np.column_stack([cx + rx * np.cos(a), cy + ry * np.sin(a)])


def rounded_rect_ring(x0, y0, x1, y1, rx, ry, seg=8):
    """Closed rounded-rectangle outline (counter-clockwise in SVG coords)."""
    rx = max(0.0, min(rx, abs(x1 - x0) / 2.0))
    ry = max(0.0, min(ry, abs(y1 - y0) / 2.0))
    if rx <= 1e-9 or ry <= 1e-9:
        return np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], float)
    corners = ((x1 - rx, y0 + ry, -90.0), (x1 - rx, y1 - ry, 0.0),
               (x0 + rx, y1 - ry, 90.0), (x0 + rx, y0 + ry, 180.0))
    pts = []
    for cx, cy, a0 in corners:
        for i in range(seg + 1):
            a = math.radians(a0 + 90.0 * i / seg)
            pts.append((cx + rx * math.cos(a), cy + ry * math.sin(a)))
    return np.array(pts, float)


def arc_points(p0, p1, rx, ry, phi_deg, large, sweep, steps_per_rad=8.0):
    """Convert an SVG elliptical arc to a list of points (excluding p0)."""
    rx, ry = abs(rx), abs(ry)
    if rx < 1e-12 or ry < 1e-12 or np.allclose(p0, p1):
        return [p1]
    phi = math.radians(phi_deg)
    cos_p, sin_p = math.cos(phi), math.sin(phi)
    dx, dy = (p0[0] - p1[0]) / 2.0, (p0[1] - p1[1]) / 2.0
    x1 = cos_p * dx + sin_p * dy
    y1 = -sin_p * dx + cos_p * dy
    lam = (x1 ** 2) / rx ** 2 + (y1 ** 2) / ry ** 2
    if lam > 1.0:
        rx, ry = rx * math.sqrt(lam), ry * math.sqrt(lam)
    num = rx ** 2 * ry ** 2 - rx ** 2 * y1 ** 2 - ry ** 2 * x1 ** 2
    den = rx ** 2 * y1 ** 2 + ry ** 2 * x1 ** 2
    coef = math.sqrt(max(0.0, num / den)) if den else 0.0
    if large == sweep:
        coef = -coef
    cxp, cyp = coef * rx * y1 / ry, -coef * ry * x1 / rx
    cx = cos_p * cxp - sin_p * cyp + (p0[0] + p1[0]) / 2.0
    cy = sin_p * cxp + cos_p * cyp + (p0[1] + p1[1]) / 2.0

    def angle(ux, uy, vx, vy):
        return math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)

    ux, uy = (x1 - cxp) / rx, (y1 - cyp) / ry
    vx, vy = (-x1 - cxp) / rx, (-y1 - cyp) / ry
    theta = angle(1.0, 0.0, ux, uy)
    sweep_angle = angle(ux, uy, vx, vy)
    if not sweep and sweep_angle > 0:
        sweep_angle -= 2 * math.pi
    elif sweep and sweep_angle < 0:
        sweep_angle += 2 * math.pi
    n = max(2, int(abs(sweep_angle) * steps_per_rad))
    out = []
    for i in range(1, n + 1):
        t = theta + sweep_angle * i / n
        x = cx + rx * math.cos(t) * cos_p - ry * math.sin(t) * sin_p
        y = cy + rx * math.cos(t) * sin_p + ry * math.sin(t) * cos_p
        out.append(np.array([x, y]))
    return out


def path_rings(d, steps=12):
    """Flatten an SVG path into its subpaths (list of closed point arrays)."""
    tokens = _PATH_TOKEN_RE.findall(d or "")
    if not tokens:
        return []
    pts, pos, sub = [], np.zeros(2), np.zeros(2)
    starts = [0]  # pts index where each subpath begins
    prev_c = prev_q = None
    cmd, i = "M", 0

    while i < len(tokens):
        if tokens[i].isalpha():
            cmd = tokens[i]
            i += 1
            if cmd in "Zz":
                pts.append(sub.copy())
                pos, prev_c, prev_q = sub.copy(), None, None
                continue
        upper = cmd.upper()
        need = _PATH_ARGS[upper]
        if i + need > len(tokens):
            break
        v = np.array([float(t) for t in tokens[i:i + need]])
        i += need
        rel = cmd.islower()
        base = pos if rel else np.zeros(2)

        if upper == "M":
            pos = v[:2] + base
            sub = pos.copy()
            if pts:
                starts.append(len(pts))
            pts.append(pos.copy())
            cmd = "l" if rel else "L"
            prev_c = prev_q = None
        elif upper == "L":
            pos = v[:2] + base
            pts.append(pos.copy())
            prev_c = prev_q = None
        elif upper == "H":
            pos = np.array([v[0] + base[0], pos[1]])
            pts.append(pos.copy())
            prev_c = prev_q = None
        elif upper == "V":
            pos = np.array([pos[0], v[0] + base[1]])
            pts.append(pos.copy())
            prev_c = prev_q = None
        elif upper in ("C", "S"):
            if upper == "C":
                c1 = v[0:2] + base
                c2 = v[2:4] + base
                end = v[4:6] + base
            else:
                c1 = 2 * pos - prev_c if prev_c is not None else pos
                c2 = v[0:2] + base
                end = v[2:4] + base
            t = np.linspace(0.0, 1.0, steps + 1)[1:, None]
            for ti in t:
                mt = 1.0 - ti
                pts.append((mt ** 3) * pos + 3 * mt ** 2 * ti * c1
                           + 3 * mt * ti ** 2 * c2 + ti ** 3 * end)
            prev_c, prev_q, pos = c2, None, end
        elif upper in ("Q", "T"):
            if upper == "Q":
                c1 = v[0:2] + base
                end = v[2:4] + base
            else:
                c1 = 2 * pos - prev_q if prev_q is not None else pos
                end = v[0:2] + base
            t = np.linspace(0.0, 1.0, steps + 1)[1:, None]
            for ti in t:
                mt = 1.0 - ti
                pts.append(mt ** 2 * pos + 2 * mt * ti * c1 + ti ** 2 * end)
            prev_q, prev_c, pos = c1, None, end
        else:  # A: elliptical arc
            rx, ry, phi = abs(v[0]), abs(v[1]), v[2]
            large, sweep_flag = v[3] != 0, v[4] != 0
            end = v[5:7] + base
            pts.extend(arc_points(pos, end, rx, ry, phi, large, sweep_flag))
            prev_c = prev_q = None
            pos = end

    starts.append(len(pts))
    rings = []
    for a, b in zip(starts[:-1], starts[1:]):
        ring = np.array(pts[a:b], float)
        if len(ring) >= 2 and np.allclose(ring[0], ring[-1]):
            ring = ring[:-1]
        if len(ring) >= 3:
            rings.append(ring)
    return rings


def read_shapes(path):
    """Walk the SVG tree and return (shapes, viewbox)."""
    root = ET.parse(path).getroot()
    vb = [float(v) for v in re.findall(_NUMBER, root.get("viewBox") or "")]
    if len(vb) == 4:
        viewbox = (vb[0], vb[1], vb[2], vb[3])
    else:
        viewbox = (0.0, 0.0, float(root.get("width", 0) or 0),
                   float(root.get("height", 0) or 0))

    shapes = []

    def walk(el, ctm):
        sd = style_dict(el)
        if sd.get("display", "").strip() == "none" or \
                sd.get("visibility", "").strip() == "hidden":
            return
        kind = tag(el)
        if kind in ("defs", "marker", "pattern", "symbol", "clippath", "mask",
                    "filter", "style", "title", "desc", "metadata"):
            return
        ctm = ctm @ parse_transform(el.get("transform"))
        label = (el.get("label")
                 or el.get("{http://www.inkscape.org/namespaces/inkscape}label")
                 or "")
        sid = el.get("id") or ""
        if kind in _CONTAINERS:
            for child in el:
                walk(child, ctm)
            return
        if kind not in _SHAPES:
            return

        def num(name):
            raw = el.get(name)
            if raw is None:
                return 0.0
            found = re.findall(_NUMBER, raw)
            return float(found[0]) if found else 0.0

        info = {}
        if kind == "rect":
            x, y = num("x"), num("y")
            w, h = num("width"), num("height")
            if w <= 0 or h <= 0:
                return
            rx_raw, ry_raw = el.get("rx"), el.get("ry")
            rx = num("rx")
            ry = num("ry") if ry_raw else rx
            if not rx_raw:
                rx = ry
            ring = rounded_rect_ring(x, y, x + w, y + h, rx, ry)
            rings = [ring]
            info = {"kind": "rect", "w": w, "h": h, "rx": rx}
        elif kind in ("circle", "ellipse"):
            cx, cy = num("cx"), num("cy")
            if kind == "circle":
                rx = ry = num("r")
            else:
                rx, ry = num("rx"), num("ry")
            if rx <= 0 or ry <= 0:
                return
            rings = [ellipse_ring(cx, cy, rx, ry)]
            info = {"kind": "ellipse", "r": (rx + ry) / 2.0}
        else:  # polygon / polyline / path
            if kind == "path":
                rings = path_rings(el.get("d"))
            else:
                vals = [float(v) for v in re.findall(_NUMBER, el.get("points") or "")]
                if len(vals) < 6:
                    return
                rings = [np.array(vals, float).reshape(-1, 2)]
            if not rings:
                return
            info = {"kind": kind}
        clean = []
        for r in rings:
            if len(r) >= 2 and np.allclose(r[0], r[-1]):
                r = r[:-1]
            if len(r) >= 3:
                clean.append(r)
        rings = clean
        if not rings:
            return
        # largest ring first; smaller ones are holes (an annular pad, say)
        rings.sort(key=lambda r: -abs(ring_area(r)))
        info.update(rings=rings, ring=rings[0], ctm=ctm, label=label, id=sid)
        shapes.append(info)

    walk(root, np.eye(3))
    return shapes, viewbox


# --------------------------------------------------------------------------
# Geometry helpers
# --------------------------------------------------------------------------


def ring_area(ring):
    x, y = ring[:, 0], ring[:, 1]
    return 0.5 * float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)))


def ring_center(ring):
    a = ring_area(ring)
    if abs(a) < 1e-12:
        return ring.mean(axis=0)
    x, y = ring[:, 0], ring[:, 1]
    xn, yn = np.roll(x, -1), np.roll(y, -1)
    cross = x * yn - xn * y
    return np.array([np.sum((x + xn) * cross), np.sum((y + yn) * cross)]) / (6 * a)


def ccw(ring):
    """Same ring wound counter-clockwise (outward walls point outwards)."""
    return ring if ring_area(ring) >= 0 else ring[::-1].copy()


def cw(ring):
    """Same ring wound clockwise, as used for the walls of a hole."""
    return ring if ring_area(ring) < 0 else ring[::-1].copy()


def offset_ring(ring, d):
    """Ring moved inward by d, mitred at the corners (input wound CCW)."""
    r = ccw(ring)
    if abs(d) < 1e-9:
        return r
    n = len(r)
    out = np.empty_like(r)
    for i in range(n):
        p0, p1, p2 = r[i - 1], r[i], r[(i + 1) % n]
        e1, e2 = p1 - p0, p2 - p1
        l1, l2 = float(np.hypot(*e1)), float(np.hypot(*e2))
        if l1 < 1e-12 or l2 < 1e-12:
            out[i] = p1
            continue
        n1 = np.array([e1[1], -e1[0]]) / l1  # outward normal, CCW ring
        n2 = np.array([e2[1], -e2[0]]) / l2
        m = n1 + n2
        lm = float(np.hypot(*m))
        if lm < 1e-9:
            m, lm = n1, 1.0
        m = m / lm
        # divide by cos(half angle) so straight walls move by exactly d
        out[i] = p1 - m * (d / max(0.3, float(m @ n1)))
    return out


def _point_edge_distance(pts, ring):
    """Distance from every point to every edge of a ring (M x N matrix)."""
    a = ring
    b = np.roll(ring, -1, axis=0)
    ab = b - a
    denom = np.maximum((ab ** 2).sum(axis=1), 1e-12)
    d = np.asarray(pts, float)[:, None, :] - a[None, :, :]
    t = np.clip((d * ab[None]).sum(axis=2) / denom[None], 0.0, 1.0)
    q = a[None] + t[..., None] * ab[None]
    return np.linalg.norm(np.asarray(pts, float)[:, None, :] - q, axis=2)


def ring_clearance(outer, holes):
    """Smallest distance between the case outline and any hole boundary."""
    best = float("inf")
    for hole in holes:
        best = min(best, float(_point_edge_distance(hole, outer).min()))
    return best


def min_hole_gap(groups):
    """Smallest distance between two different holes (inf if there is one)."""
    rings = [(gi, r) for gi, group in enumerate(groups) for r in group]
    best = float("inf")
    for i in range(len(rings)):
        for j in range(i + 1, len(rings)):
            if rings[i][0] == rings[j][0]:
                continue
            a, b = rings[i][1], rings[j][1]
            best = min(best,
                       float(_point_edge_distance(a, b).min()),
                       float(_point_edge_distance(b, a).min()))
    return best


def scale_ring(ring, factor):
    c = ring_center(ring)
    return c + (ring - c) * factor


def triangulate(rings, z):
    """Even-odd scanline fill of a ring set; returns (M, 3, 3) triangles."""
    if not rings:
        return []
    segs = [np.column_stack([ring, np.roll(ring, -1, axis=0)]) for ring in rings]
    seg = np.concatenate(segs)
    seg = seg[np.abs(seg[:, 1] - seg[:, 3]) > 1e-12]
    if not len(seg):
        return []
    x0s, y0s, x1s, y1s = seg.T
    ys = np.unique(np.concatenate([r[:, 1] for r in rings]))
    if len(ys) < 2:
        return []
    lo, hi = ys[:-1], ys[1:]
    mid = (0.5 * (lo + hi))[:, None]
    dy = (y1s - y0s)[None, :]
    dx = (x1s - x0s)[None, :]
    xs0 = x0s[None, :]
    ys0 = y0s[None, :]
    ys1 = y1s[None, :]
    crossing = ((ys0 <= mid) & (mid < ys1)) | ((ys1 <= mid) & (mid < ys0))
    if not crossing.any():
        return []

    def at(y):
        return xs0 + (y - ys0) / dy * dx

    x_mid = at(mid)
    x_lo = at(lo[:, None])
    x_hi = at(hi[:, None])
    out = []
    for b in range(len(lo)):
        hit = crossing[b]
        if not hit.any():
            continue
        order = np.argsort(x_mid[b][hit], kind="stable")
        a0 = x_lo[b][hit][order]
        a1 = x_hi[b][hit][order]
        yb, yt = lo[b], hi[b]
        for i in range(0, len(order) - 1, 2):
            p0 = np.array([a0[i], yb, z])
            p1 = np.array([a0[i + 1], yb, z])
            p2 = np.array([a1[i + 1], yt, z])
            p3 = np.array([a1[i], yt, z])
            out.append(np.array([p0, p1, p2]))
            out.append(np.array([p0, p2, p3]))
    return out


class Mesh:
    def __init__(self):
        self.tris = []
        self.cols = []
        self.sheen = []

    def add(self, triangle, color, sheen=False):
        self.tris.append(np.asarray(triangle, float))
        self.cols.append(np.asarray(color, float))
        self.sheen.append(sheen)

    def add_cap(self, rings, z, color, flip=False, sheen=False):
        for tri in triangulate(rings, z):
            self.add(tri[::-1] if flip else tri, color, sheen)

    def add_walls(self, rings, z0, z1, color):
        for ring in rings:
            nxt = np.roll(ring, -1, axis=0)
            for p, q in zip(ring, nxt):
                a = np.array([p[0], p[1], z0])
                b = np.array([q[0], q[1], z0])
                c = np.array([q[0], q[1], z1])
                d = np.array([p[0], p[1], z1])
                self.add(np.array([a, b, c]), color)
                self.add(np.array([a, c, d]), color)

    def add_slab(self, outer, holes, z0, z1, color, bottom=False):
        rings = [ccw(outer)]
        for hole in holes:
            if isinstance(hole, np.ndarray):
                rings.append(cw(hole))
            else:  # a group: hole boundary first, then what is solid inside it
                rings.append(cw(hole[0]))
                rings.extend(ccw(r) for r in hole[1:])
        if bottom:
            self.add_cap(rings, z0, color, flip=True)
        self.add_cap(rings, z1, color)
        self.add_walls(rings, z0, z1, color)




# --------------------------------------------------------------------------
# Renderer
# --------------------------------------------------------------------------


def render(mesh, out_path, size=(1400, 900), elev=60.0, azim=0.0, ss=2,
           bg_top=(0.96, 0.97, 0.98), bg_bottom=(0.83, 0.86, 0.90),
           margin=0.07, shadow=0.14, shadow_color=(0.25, 0.27, 0.31),
           shadow_light=(-0.22, -0.32, 0.92), transparent=False,
           quality=90, lossless=False):
    tris = np.asarray(mesh.tris)
    base_cols = np.asarray(mesh.cols)

    # ---- camera basis (orthographic) ----
    az, el = math.radians(azim), math.radians(elev)
    eye = np.array([math.sin(az) * math.cos(el),
                    -math.cos(az) * math.cos(el),
                    math.sin(el)])
    fwd = -eye / np.linalg.norm(eye)          # camera -> scene
    right = np.cross(fwd, [0.0, 0.0, 1.0])
    right /= np.linalg.norm(right)
    up = np.cross(right, fwd)

    # ---- flat shading, two-sided normals ----
    normals = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    length = np.linalg.norm(normals, axis=1)
    keep = length > 1e-9
    tris, base_cols, normals, length = (tris[keep], base_cols[keep],
                                        normals[keep], length[keep])
    ls = np.asarray(mesh.sheen, dtype=bool)
    if len(ls):
        ls = ls[keep]
    normals = normals / np.maximum(length, 1e-12)[:, None]
    key = np.array([-0.38, -0.52, 0.76])
    key /= np.linalg.norm(key)
    fill = np.array([0.55, 0.20, 0.55])
    fill /= np.linalg.norm(fill)
    light = (0.34 + 0.68 * np.clip(normals @ key, 0, 1)
             + 0.20 * np.clip(normals @ fill, 0, 1))
    cols = np.clip(base_cols * light[:, None], 0.0, 1.0).astype(np.float32)

    # ---- projection ----
    sx = tris @ right
    sy = tris @ up
    depth = tris @ fwd
    all_x, all_y = sx.ravel(), sy.ravel()
    span_x, span_y = np.ptp(all_x), np.ptp(all_y)
    W = size[0] * ss
    H = (ss * max(1, int(round(W * span_y / max(span_x, 1e-9) / ss)))
         if size[1] is None else size[1] * ss)
    k = min(W * (1 - 2 * margin) / max(span_x, 1e-9),
            H * (1 - 2 * margin) / max(span_y, 1e-9))
    cx, cy = (all_x.max() + all_x.min()) / 2, (all_y.max() + all_y.min()) / 2
    px = (sx - cx) * k + W / 2
    py = H / 2 - (sy - cy) * k

    # ---- background ----
    if transparent:
        img = np.zeros((H, W, 3), np.float32)
        cover = np.zeros((H, W), np.float32)
    else:
        ramp = np.linspace(0, 1, H, dtype=np.float32)[:, None, None]
        img = (np.array(bg_top, np.float32) * (1 - ramp)
               + np.array(bg_bottom, np.float32) * ramp)
        img = np.ascontiguousarray(np.broadcast_to(img, (H, W, 3)))
        cover = None

    # ---- ground shadow ----
    shadow_a = None
    if shadow > 0:
        mask = _shadow_mask(tris, right, up, cx, cy, k, W, H,
                            shadow_light, max(1, int(2.5 * k / 4)), 4)
        mask *= shadow * 0.85
        if transparent:
            shadow_a = mask  # composited under the model below
        else:
            img = img * (1 - mask)
            img += np.array(shadow_color, np.float32) * mask
            img = np.ascontiguousarray(img)

    # ---- model ----
    gloss = np.zeros((H, W), np.float32) if ls.any() else None
    marks = ls if gloss is not None else np.zeros(len(px), bool)
    zbuf = np.full((H, W), np.inf, dtype=np.float32)
    for tx, ty, tz, color, mark in zip(px, py, depth, cols, marks):
        _fill_triangle(img, tx, ty, color, zbuf, tz, cover,
                       gloss if mark else None)
    if gloss is not None:
        img = _glass_sheen(img, gloss)

    out_h = H // ss
    img = np.clip(img, 0, 1)
    if cover is None:
        if ss > 1:
            img = img.reshape(out_h, ss, size[0], ss, 3).mean(axis=(1, 3))
        _save(Image.fromarray((img * 255 + 0.5).astype(np.uint8)), out_path,
              quality, lossless)
        return

    # transparent: average premultiplied colour, then unpremultiply so the
    # edge pixels hold the model colour only (no background fringe)
    if shadow_a is not None:
        a = cover[..., None]
        out_a = a + shadow_a * (1 - a)
        img = (img * a + np.array(shadow_color, np.float32)
               * shadow_a * (1 - a)) / np.maximum(out_a, 1e-6)
        cover = out_a[..., 0]
    alpha = cover.reshape(out_h, ss, size[0], ss).mean(axis=(1, 3))
    rgb = img.reshape(out_h, ss, size[0], ss, 3).mean(axis=(1, 3))
    rgb /= np.maximum(alpha, 1e-6)[..., None]
    # outside the model keep the usual background colour (alpha 0): harmless
    # for compositing, and previews that ignore alpha still look right
    ramp = np.linspace(0, 1, out_h, dtype=np.float32)[:, None, None]
    bg = (np.array(bg_top, np.float32) * (1 - ramp)
          + np.array(bg_bottom, np.float32) * ramp)
    rgb = np.where(alpha[..., None] > 0.0, rgb, bg)
    rgba = np.dstack([np.clip(rgb, 0, 1), np.clip(alpha, 0, 1)])
    _save(Image.fromarray((rgba * 255 + 0.5).astype(np.uint8)), out_path,
          quality, lossless)


def _save(image, out_path, quality, lossless):
    """Write the frame, honouring the extension (.png or .webp)."""
    if str(out_path).lower().endswith(".webp"):
        image.save(out_path, "WEBP", lossless=lossless, quality=quality,
                   method=6)
    else:
        image.save(out_path)


def _shadow_mask(tris, right, up, cx, cy, k, W, H, light_dir, radius, step):
    """Project the mesh onto the ground and rasterise it small, then blur."""
    light = np.array(light_dir, float)
    light /= np.linalg.norm(light)
    t = tris[:, :, 2] / light[2]
    proj = tris - t[:, :, None] * light
    qx = ((proj @ right) - cx) * k + W / 2
    qy = H / 2 - ((proj @ up) - cy) * k
    w, h = max(W // step, 1), max(H // step, 1)
    small = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(small)
    for x, y in zip(qx / step, qy / step):
        draw.polygon([(x[0], y[0]), (x[1], y[1]), (x[2], y[2])], fill=255)
    m = np.asarray(small, dtype=np.float32) / 255.0
    m = _boxblur(m, radius)
    m = np.repeat(np.repeat(m, step, axis=0), step, axis=1)
    mask = np.zeros((H, W, 1), np.float32)
    hh, ww = min(H, m.shape[0]), min(W, m.shape[1])
    mask[:hh, :ww, 0] = m[:hh, :ww]
    return mask


def _boxblur(a, r):
    for axis in (0, 1):
        n = a.shape[axis]
        pad = [(r + 1, r), (0, 0)] if axis == 0 else [(0, 0), (r + 1, r)]
        c = np.cumsum(np.pad(a, pad, mode="edge"), axis=axis)
        lo, hi = [slice(None)] * 2, [slice(None)] * 2
        lo[axis], hi[axis] = slice(2 * r + 1, 2 * r + 1 + n), slice(0, n)
        a = (c[tuple(lo)] - c[tuple(hi)]) / (2 * r + 1)
    return a


def _glass_sheen(img, gloss, strength=0.13):
    """Fake a reflection on a glossy panel: a soft diagonal streak."""
    rows = np.flatnonzero(gloss.any(axis=1))
    cols = np.flatnonzero(gloss.any(axis=0))
    if not len(rows) or not len(cols):
        return img
    r0, r1 = rows[0], rows[-1] + 1
    c0, c1 = cols[0], cols[-1] + 1
    sub = gloss[r0:r1, c0:c1]
    h, w = sub.shape
    u = np.arange(w, dtype=np.float32)[None, :] / max(w - 1, 1)
    v = np.arange(h, dtype=np.float32)[:, None] / max(h - 1, 1)
    t = 0.62 * u + 0.38 * v
    band = (np.exp(-(((t - 0.34) / 0.16) ** 2))
            + 0.45 * np.exp(-(((t - 0.72) / 0.10) ** 2)))
    s = (strength * sub * np.clip(band, 0.0, 1.0))[..., None]
    out = img.copy()
    tile = out[r0:r1, c0:c1]
    tile *= 1.0 - s
    tile += np.array([0.93, 0.96, 1.00], np.float32) * s
    out[r0:r1, c0:c1] = tile
    return out


def _fill_triangle(img, tx, ty, value, zbuf, tz, cover=None, gloss=None):
    """Rasterise one screen-space triangle with a depth test."""
    h, w = zbuf.shape
    x0 = max(int(tx.min()), 0)
    x1 = min(int(np.ceil(tx.max())), w - 1)
    y0 = max(int(ty.min()), 0)
    y1 = min(int(np.ceil(ty.max())), h - 1)
    if x1 < x0 or y1 < y0:
        return
    ax, ay = tx[0], ty[0]
    bx, by = tx[1], ty[1]
    cx, cy = tx[2], ty[2]
    area = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
    if abs(area) < 1e-12:
        return
    # barycentrics straight from 1-D ranges: broadcasting avoids meshgrid
    xs = (np.arange(x0, x1 + 1, dtype=np.float32) + 0.5 - cx)[None, :]
    ys = (np.arange(y0, y1 + 1, dtype=np.float32) + 0.5 - cy)[:, None]
    inv = 1.0 / area
    wa = ((by - cy) * xs + (cx - bx) * ys) * inv
    wb = ((cy - ay) * xs + (ax - cx) * ys) * inv
    wc = 1.0 - wa - wb
    inside = (wa >= 0) & (wb >= 0) & (wc >= 0)
    if not inside.any():
        return
    z = wa * tz[0] + wb * tz[1] + wc * tz[2]
    zsub = zbuf[y0:y1 + 1, x0:x1 + 1]
    hit = inside & (z < zsub)
    if not hit.any():
        return
    zsub[hit] = z[hit]
    img[y0:y1 + 1, x0:x1 + 1][hit] = value
    if cover is not None:
        cover[y0:y1 + 1, x0:x1 + 1][hit] = 1.0
    if gloss is not None:
        gloss[y0:y1 + 1, x0:x1 + 1][hit] = 1.0


# --------------------------------------------------------------------------
# Scene assembly
# --------------------------------------------------------------------------


def hex_rgb(text, fallback):
    """Parse '#rrggbb' (or 'rrggbb') into a 0..1 colour tuple."""
    m = re.search(r"([0-9a-fA-F]{6})", text or "")
    if not m:
        return tuple(float(v) for v in fallback)
    v = m.group(1)
    return tuple(int(v[i:i + 2], 16) / 255.0 for i in (0, 2, 4))


def point_in_ring(pt, ring):
    """Even-odd point-in-polygon test."""
    x, y = pt
    xs, ys = ring[:, 0], ring[:, 1]
    xn, yn = np.roll(xs, -1), np.roll(ys, -1)
    cross = (ys > y) != (yn > y)
    with np.errstate(divide="ignore", invalid="ignore"):
        xint = xs + (y - ys) * (xn - xs) / (yn - ys)
    return bool(np.count_nonzero(cross & (x < xint)) % 2)


def is_pad(s):
    """True for a capacitive pad: a rounded/square blob or a ring outline."""
    if s["kind"] == "ellipse":
        return True
    if s["kind"] == "rect":
        if s.get("rx", 0) > 0:
            return True
        w, h = s["w"], s["h"]
        return 0.75 <= w / h <= 1.33
    if len(s["rings"]) > 1:  # a ring pad is an outline with a real inner loop
        areas = sorted((abs(ring_area(r)) for r in s["rings"]), reverse=True)
        return areas[1] >= 0.15 * areas[0]
    return False


def build_scene(shapes, viewbox, args):
    vx, vy, vw, vh = viewbox
    # touch drawings have no 14 mm cutout to measure, so fall back to the
    # 4 units/mm export scale the DXF-derived drawings in this family use
    assumed_scale = args.scale is None
    scale = args.scale or (0.25 if args.mode == "touch" else 1.0)
    skipped = []

    def to_world(ring, ctm):
        p = ring @ ctm[:2, :2].T + ctm[:2, 2]
        return np.column_stack([(p[:, 0] - vx - vw / 2) * scale,
                                (vh / 2 - (p[:, 1] - vy)) * scale])

    def refresh_world():
        for sh in shapes:
            sh["world_rings"] = [to_world(r, sh["ctm"]) for r in sh["rings"]]
            sh["world"] = sh["world_rings"][0]

    def name_of(s):
        return f"{s['label']}/{s['id']}".lower()

    def world_area(s):
        return abs(ring_area(s["world"]))

    refresh_world()

    # --- case ---
    case = next((s for s in shapes if s["label"].strip().lower() == "case"), None)
    if case is None:
        case = max((s for s in shapes if len(s["world"]) >= 4), key=world_area)
    rest = [s for s in shapes if s is not case]

    # --- screen / pads / switches / posts ---
    screen, switches, posts, pads, silk = [], [], [], [], []
    for s in rest:
        nm = name_of(s)
        if any(word in nm for word in ("oled", "display", "screen")):
            screen.append(s)
            continue
        if any(word in nm for word in args.ignore):
            skipped.append(nm)
            continue
        if args.mode == "touch":
            if is_pad(s):
                pads.append(s)
            else:
                silk.append(s)  # graphics, maybe a silkscreen on a pad
            continue
        if s["kind"] == "rect" and s.get("rx", 0) > 0:
            switches.append(s)
            continue
        if s["kind"] == "ellipse":
            posts.append(s)
            continue
        skipped.append(nm or s["kind"])

    # Keep only the dominant class of rounded squares / circles.
    if switches:
        biggest = max(max(s["w"], s["h"]) for s in switches)
        keep = [s for s in switches if max(s["w"], s["h"]) >= 0.6 * biggest]
        skipped += [name_of(s) for s in switches if not any(s is k for k in keep)]
        switches = [s for s in keep if 0.75 <= s["w"] / s["h"] <= 1.33]
    if posts:
        biggest = max(s["r"] for s in posts)
        keep = [s for s in posts if s["r"] >= 0.6 * biggest]
        skipped += [name_of(s) for s in posts if not any(s is k for k in keep)]
        posts = keep

    if args.mode == "board" and args.scale is None:
        if not switches:
            sys.exit("error: no switch cutouts found - pass --scale MM_PER_UNIT")
        cut = np.mean([max(s["w"], s["h"]) for s in switches])
        scale = args.switch_size / cut
        args.scale = scale
        refresh_world()

    if not args.screen and args.mode == "board":
        # The board has no display: leave the case solid where the panel was.
        skipped += [name_of(s) for s in screen]
        screen = []
    if args.scale is None:
        args.scale = scale

    casing = case["world"]
    case_h = args.case_height
    deck = case_h
    recess = args.recess
    hole_rings = [s["world"] for s in switches]
    post_rings = [s["world"] for s in posts]

    white = hex_rgb(args.case_color, (0.94, 0.94, 0.93))
    cap_white = hex_rgb(args.cap_color, (1.00, 1.00, 0.99))
    black = hex_rgb(args.dark_color, (0.09, 0.09, 0.10))

    mesh = Mesh()
    silk_drawn = 0

    if args.mode == "touch":
        groups = [p["world_rings"] for p in pads]
    elif args.mode == "display":
        groups = []
    else:
        groups = [[r] for r in hole_rings + post_rings + [s["world"] for s in screen]]

    # Chamfers may only eat the flat deck, never reach a cutout
    chamfer = max(0.0, args.chamfer)
    chamfer_limited = False
    all_holes = [r for grp in groups for r in grp]
    clearance = ring_clearance(ccw(casing), all_holes) if all_holes else 0.0
    if chamfer > 0 and all_holes:
        limit = max(0.0, clearance - 0.25)
        chamfer_limited = chamfer > limit
        chamfer = min(chamfer, limit)

    if args.hole_chamfer is None:
        # pocket rims only get a bevel on the touch boards, where the pads are
        # the main visible feature; on switch boards it reads as a raised lip
        hole_chamfer = chamfer if args.mode == "touch" else 0.0
    else:
        hole_chamfer = max(0.0, args.hole_chamfer)
    hole_limited = False
    if hole_chamfer > 0 and all_holes:
        gap = min_hole_gap(groups)
        limit = clearance - chamfer - 0.2
        if np.isfinite(gap):
            limit = min(limit, (gap - 0.3) / 2.0)
        if hole_chamfer > limit:
            hole_limited = True
            hole_chamfer = max(0.0, limit)

    if args.mode == "touch":
        holes = [(grp, deck - recess, hole_chamfer) for grp in groups]
    elif args.mode == "display":
        holes = []
    else:
        holes = [([r], 0.0, hole_chamfer) for r in hole_rings]
        holes += [([r], deck - recess, 0.0) for r in post_rings]
        holes += [([r], deck - recess, hole_chamfer) for r in
                  (s["world"] for s in screen)]
    add_case(mesh, casing, holes, 0.0, deck, recess, chamfer, white,
             bottom=args.elev < 2)

    if args.mode == "touch":
        # Touch boards: every pad is a pocket with the PCB at the bottom.
        pad_groups = [p["world_rings"] for p in pads]
        pad_rings = [p["world"] for p in pads]
        pcb = 0.30
        for group in pad_groups:
            plate = [scale_ring(r, 0.995) for r in group]
            mesh.add_slab(plate[0], plate[1:], deck - recess, deck - recess + pcb,
                          black)
        for s in silk:
            if any(point_in_ring(ring_center(s["world"]), p) for p in pad_rings):
                mesh.add_cap([s["world"]], deck + 0.01,
                             hex_rgb(args.silk_color, (0.95, 0.95, 0.94)))
                silk_drawn += 1
            else:
                skipped.append(name_of(s) or s["kind"])

    if args.mode == "display":
        # The face is a sheet of glass resting on the case; everything the
        # drawing shows on it is a graphic under the glass, not a cut-out.
        display = sorted(screen, key=world_area, reverse=True)
        glass_shape = display[0] if display else case
        active = display[1] if len(display) > 1 else None
        graphics = display[2:] + list(switches)
        ring = offset_ring(ccw(glass_shape["world"]), max(0.0, args.glass_inset))
        gz0, gz1 = deck, deck + args.glass_height
        gc = max(0.0, min(args.glass_chamfer, args.glass_height))
        top = offset_ring(ring, gc)
        glass = np.array(hex_rgb(args.dark_color, (0.09, 0.09, 0.10)), np.float32)
        if gc > 0:
            mesh.add_walls([ring], gz0, gz1 - gc, glass)
            _loft_walls(mesh, ring, top, gz1 - gc, gz1, glass)
        else:
            mesh.add_walls([ring], gz0, gz1, glass)
        mesh.add_cap([top], gz1, glass, sheen=True)
        if active is not None:
            mesh.add_cap([active["world"]], gz1 + 0.01,
                         np.clip(glass * 1.5 + 0.03, 0, 1))
        for g in graphics:
            mesh.add_cap([g["world"]], gz1 + 0.02,
                         np.clip(glass * 2.2 + 0.06, 0, 1))

    # screen panel, sitting in its recess
    for s in (screen if args.mode == "board" else []):
        inset = scale_ring(s["world"], 0.995)
        mesh.add_slab(inset, [], deck - recess, deck - 0.4, black)

    # round holes: 3 mm post rising 2 mm above the deck
    for s in (posts if args.mode != "display" else []):
        c = ring_center(s["world"])
        r = args.post_diameter / 2.0
        top = ellipse_ring(c[0], c[1], r, r, 48)
        bottom = np.column_stack([top[:, 0], top[:, 1], np.full(len(top), deck - recess)])
        upper = np.column_stack([top[:, 0], top[:, 1], np.full(len(top), deck + args.post_height)])
        _loft_z(mesh, bottom, upper, black)
        mesh.add_cap([top], deck + args.post_height, black)

    # switches: tapered square out of every cutout
    for s in (switches if args.mode != "display" else []):
        base = ccw(s["world"])
        # sqrt(area) is the side length even when the cutout is rotated
        cut = math.sqrt(abs(ring_area(base)))
        top = scale_ring(base, args.switch_top / cut)
        top = np.column_stack([top, np.full(len(top), deck + args.switch_height)])
        btm = np.column_stack([base, np.full(len(base), deck)])
        _loft_z(mesh, btm, top, black)

        # keycap: straight skirt, then a frustum up to the smaller top
        cap = scale_ring(base, args.keycap_size / cut)
        cap_top = scale_ring(base, args.keycap_top / cut)
        z0 = deck + args.switch_height
        z1 = z0 + args.keycap_height
        lip = min(args.keycap_lip, args.keycap_height)
        skirt = np.column_stack([cap, np.full(len(cap), z0)])
        shoulder = np.column_stack([cap, np.full(len(cap), z0 + lip)])
        c1 = np.column_stack([cap_top, np.full(len(cap_top), z1)])
        mesh.add_cap([cap], z0, cap_white, flip=True)
        _loft_z(mesh, skirt, shoulder, cap_white)
        _loft_z(mesh, shoulder, c1, cap_white)
        mesh.add_cap([cap_top], z1, cap_white)

    return mesh, dict(scale=scale, case=casing, switches=switches, posts=posts,
                      screen=screen, skipped=skipped, mode=args.mode,
                      pads=len(pads), silk=silk_drawn, cells=len(graphics)
                      if args.mode == "display" else 0,
                      chamfer=chamfer, chamfer_limited=chamfer_limited,
                      hole_chamfer=hole_chamfer, hole_limited=hole_limited,
                      assumed_scale=assumed_scale)


def add_case(mesh, casing, holes, z0, z1, recess, chamfer, color, bottom=False):
    """Case body: vertical walls and pockets, chamfered rim and pocket edges.

    ``holes`` is a list of ``(rings, z_bottom, rim_chamfer)``: ``rings`` starts
    with the pocket boundary and may list the solids enclosed by it (an annular
    pad), ``z_bottom`` is where the pocket starts (``z0`` for a through hole)
    and ``rim_chamfer`` the bevel on its top edge.
    """
    outer = ccw(casing)
    c = max(0.0, min(chamfer, z1 - z0))
    zt = z1 - c

    def outline(z):
        return outer if c <= 0 else offset_ring(outer, min(c, max(0.0, z - zt)))

    if zt > z0:
        mesh.add_walls([outer], z0, zt, color)
    if c > 0:
        _loft_walls(mesh, outer, outline(z1), zt, z1, color)

    tops, through, has_recess = [], [], False
    for rings, zb, rim in holes:
        ch = max(0.0, min(rim, recess * 0.8, z1 - zb))
        for k, ring in enumerate(rings):
            top = offset_ring(ring, -ch if k == 0 else ch)
            wind = cw if k == 0 else ccw
            base, top = wind(ring), wind(top)
            mesh.add_walls([base], zb, z1 - ch, color)
            if ch > 0:
                _loft_walls(mesh, base, top, z1 - ch, z1, color)
            tops.append(top)
        if zb <= z0 + 1e-9:
            through.extend(rings)
        else:
            has_recess = True

    if bottom:
        mesh.add_cap([outer] + through, z0, color, flip=True)
    if has_recess:
        mesh.add_cap([outline(z1 - recess)] + through, z1 - recess, color)
    mesh.add_cap([outline(z1)] + tops, z1, color)


def _loft_walls(mesh, r0, r1, z0, z1, color):
    for i in range(len(r0)):
        j = (i + 1) % len(r0)
        a = np.array([*r0[i], z0])
        b = np.array([*r0[j], z0])
        c = np.array([*r1[j], z1])
        d = np.array([*r1[i], z1])
        mesh.add(np.array([a, b, c]), color)
        mesh.add(np.array([a, c, d]), color)


def _loft_z(mesh, bottom, top, color):
    """Loft two rings already carrying explicit z values."""
    for i in range(len(bottom)):
        j = (i + 1) % len(bottom)
        a, b = bottom[i], bottom[j]
        c, d = top[j], top[i]
        mesh.add(np.array([a, b, c]), color)
        mesh.add(np.array([a, c, d]), color)


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------


def read_config(path):
    try:
        return Path(path).read_text(errors="ignore")
    except OSError:
        return None


def config_has_display(text):
    """True if a board config header enables the I2C display."""
    if text is None:
        return None
    m = re.search(r"^\s*#\s*define\s+HAS_I2C_DISPLAY\s+(\S+)", text, re.M)
    if not m:
        return False
    try:
        return int(m.group(1), 0) != 0
    except ValueError:
        return True


def config_is_display(text):
    """True if the board is a touchscreen keypad (the face is a display)."""
    if text is None:
        return False
    return bool(re.search(r"^\s*#\s*define\s+MATRIX_TOUCH_KEYPAD\s+1\b",
                          text, re.M))


def config_is_touch(text):
    """True if the config drives capacitive touch pads (TOUCH_GPxx)."""
    if text is None:
        return None
    return bool(re.search(r"^\s*#\s*define\s+TOUCH_GP\w*\s+1\b", text, re.M))


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Render an extruded 3D preview of a board drawing in SVG.")
    ap.add_argument("svg", type=Path, help="input SVG")
    ap.add_argument("-o", "--out", type=Path,
                    help="output image; .webp writes WebP, anything else PNG "
                         "(default: <svg>.png)")
    ap.add_argument("--size", default="1600x900", help="image size, WxH")
    ap.add_argument("--elev", type=float, default=60.0, help="camera elevation, degrees")
    ap.add_argument("--azim", type=float, default=0.0, help="camera azimuth, degrees (0 = front)")
    ap.add_argument("--scale", type=float, default=None, help="mm per SVG unit (default: derived)")
    ap.add_argument("--switch-size", type=float, default=14.0,
                    help="assumed switch cutout size in mm (default 14)")
    ap.add_argument("--case-height", type=float, default=10.0, help="case thickness in mm")
    ap.add_argument("--chamfer", type=float, default=0.5,
                    help="45-degree chamfer on the top edge, mm (0 = sharp)")
    ap.add_argument("--glass-height", type=float, default=1.2,
                    help="thickness of the display glass, mm")
    ap.add_argument("--glass-inset", type=float, default=0.8,
                    help="how far the glass is set in from the case edge, mm")
    ap.add_argument("--glass-chamfer", type=float, default=0.3,
                    help="chamfer on the rim of the glass, mm")
    ap.add_argument("--hole-chamfer", type=float, default=None,
                    help="45-degree chamfer on the pocket rims, mm "
                         "(default: same as --chamfer on touch boards, 0 otherwise)")
    ap.add_argument("--recess", type=float, default=1.0,
                    help="recess depth for pads/screen/holes, mm")
    ap.add_argument("--post-diameter", type=float, default=3.0, help="round-hole post diameter, mm")
    ap.add_argument("--post-height", type=float, default=2.0, help="post height above deck, mm")
    ap.add_argument("--switch-height", type=float, default=4.0, help="switch height above deck, mm")
    ap.add_argument("--switch-top", type=float, default=11.5, help="switch top width, mm")
    ap.add_argument("--keycap-size", type=float, default=16.4, help="keycap base width, mm")
    ap.add_argument("--keycap-top", type=float, default=13.71,
                    help="keycap top width, mm; 13.71 is a 20 degree draft "
                         "over the tapered part of a 16.4 mm cap")
    ap.add_argument("--keycap-height", type=float, default=5.0, help="keycap height, mm")
    ap.add_argument("--keycap-lip", type=float, default=1.3,
                    help="straight part of the keycap side, mm")
    ap.add_argument("--case-color", default="#f0f0ee", help="case colour")
    ap.add_argument("--silk-color", default="#f2f2f0",
                    help="silkscreen graphics on a touch pad")
    ap.add_argument("--cap-color", default="#ffffff", help="keycap colour")
    ap.add_argument("--dark-color", default="#17171a",
                    help="switches, screen and posts")
    ap.add_argument("--ignore", nargs="*", default=["led", "logo", "diode"],
                    help="id/label keywords to drop")
    ap.add_argument("--screen", choices=("auto", "on", "off"), default="auto",
                    help="draw the display; auto = ask the board config header")
    ap.add_argument("--mode", choices=("auto", "board", "touch", "display"),
                    default="auto",
                    help="what the drawing is: switch cutouts, touch pads with "
                         "the PCB showing, or a display on top of the case "
                         "(auto = ask the board config header)")
    ap.add_argument("--config", type=Path, default=None,
                    help="board config header (default: BoardConfig.h next to the SVG)")
    ap.add_argument("--bg", choices=("gradient", "transparent"), default="gradient",
                    help="image background (default: gradient)")
    ap.add_argument("--ss", type=int, default=2, help="supersampling factor")
    ap.add_argument("--shadow", type=float, default=None,
                    help="ground shadow strength (default: 0.14, or 0 when the "
                         "background is transparent)")
    ap.add_argument("--shadow-color", default="#40454f",
                    help="ground shadow colour (default #40454f)")
    ap.add_argument("--quality", type=int, default=90,
                    help="WebP quality 0-100 for a .webp output path (default 90)")
    ap.add_argument("--lossless", action="store_true",
                    help="write a lossless .webp (larger, pixel-identical)")
    args = ap.parse_args(argv)

    w, h = args.size.lower().split("x")
    w, h = int(w), (None if h == "auto" else int(h))
    out = args.out or args.svg.with_suffix(".png")

    # What kind of board is this?  Drawings are often shared (symlinked) between
    # variants, so the config header next to the SVG is the source of truth.
    cfg = args.config
    if cfg is None:
        candidate = args.svg.parent / "BoardConfig.h"
        cfg = candidate if candidate.is_file() else None
    config = read_config(cfg) if cfg is not None else None

    notes = {}
    if args.screen == "auto":
        has = config_has_display(config)
        args.screen = "on" if has is None or has else "off"
        if has is not None:
            notes["screen"] = f"config: {'HAS_I2C_DISPLAY' if has else 'no display'}"
    if args.mode == "auto":
        if config_is_display(config):
            args.mode = "display"
            notes["mode"] = "config: MATRIX_TOUCH_KEYPAD"
        elif config_is_touch(config):
            args.mode = "touch"
            notes["mode"] = "config: TOUCH_GPxx"
        else:
            args.mode = "board"
    args.screen = args.screen == "on"

    transparent = args.bg == "transparent"
    shadow = args.shadow if args.shadow is not None else (0.0 if transparent else 0.14)

    shapes, viewbox = read_shapes(args.svg)
    mesh, info = build_scene(shapes, viewbox, args)
    render(mesh, out, size=(w, h), elev=args.elev, azim=args.azim,
           ss=args.ss, shadow=shadow,
           shadow_color=hex_rgb(args.shadow_color, (0.25, 0.27, 0.31)),
           transparent=transparent, quality=args.quality,
           lossless=args.lossless)

    tris = np.asarray(mesh.tris)
    lo, hi = tris.reshape(-1, 3).min(axis=0), tris.reshape(-1, 3).max(axis=0)
    assumed = (" (touch default)"
               if info["assumed_scale"] and info["mode"] == "touch" else "")
    print(f"scale      {args.scale:.4f} mm/unit{assumed}")
    parts = ["case"]
    if info["mode"] == "touch":
        parts.append(f"{info['pads']} pads")
    elif info["mode"] == "display":
        parts.append("glass display")
        if info["cells"]:
            parts.append(f"{info['cells']} graphics")
    else:
        parts.append(f"{len(info['switches'])} switches")
        parts.append(f"{len(info['posts'])} posts")
        parts.append(f"{len(info['screen'])} screen")
    print(f"parts      {', '.join(parts)}")
    if info["silk"]:
        print(f"silkscreen {info['silk']} graphic(s) on the pads")
    if info["mode"] == "board":
        print(f"display    {'yes' if args.screen else 'no'}"
              + (f" ({notes['screen']})" if "screen" in notes else ""))
    print(f"mode       {info['mode']}"
          + (f" ({notes['mode']})" if "mode" in notes else ""))
    if info["chamfer"] > 0 or info["chamfer_limited"]:
        line = f"chamfer    {info['chamfer']:.2f} mm top edge"
        if info["hole_chamfer"] > 0 or info["hole_limited"]:
            line += f", {info['hole_chamfer']:.2f} mm pocket rims"
        limited = info["chamfer_limited"] or info["hole_limited"]
        print(line + (" (limited by the cutouts)" if limited else ""))
    print(f"size       {hi[0]-lo[0]:.1f} x {hi[1]-lo[1]:.1f} x {hi[2]-lo[2]:.1f} mm")
    print(f"triangles  {len(tris)}")
    if info["skipped"]:
        print(f"skipped    {len(info['skipped'])} (ignored or unclassified)")
    print(f"wrote      {out}")


if __name__ == "__main__":
    main()

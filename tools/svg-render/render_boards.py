#!/usr/bin/env python3
"""Render every board drawing under a configs folder.

A thin batch driver around ``svg2render.py``: it finds each
``<board>/board.svg``, renders it to ``<out>/<board>.png`` (or, with
``--per-board``, to ``<board>/<name>.<ext>`` next to its SVG) and prints one
line per board.  Boards are rendered in parallel processes by default, and the
board config header next to each SVG decides touch/display automatically -
so no flags are needed for the usual folder.

Flags that take values for this script (``-o``, ``-j``, ``--size``, ``--skip``,
``--ext``, ``--out-name``) are handled here; anything after ``--`` is handed to
``svg2render.py``.  The
renders come out with a transparent background unless you ask otherwise::

    ./render_boards.py --bg gradient


    ./render_boards.py ~/Development/Git/MP2040/configs -- --ss 1 --chamfer 0.3
    ./render_boards.py -j 1 --size 2400x1400 -- --elev 45 --azim 20

    # one file per board next to its svg (what the firmware embeds)
    ./render_boards.py configs --per-board --out-name preview-light \
        --ext webp -- --lossless
"""

import argparse
import concurrent.futures as futures
import contextlib
import io
import os
import sys
import time
from pathlib import Path

import svg2render

DEFAULT_CONFIGS = str(Path(__file__).resolve().parents[2] / "configs")
DEFAULT_SKIP = ()  # every folder with a board.svg gets rendered


def render_one(job):
    """Render a single board; returns (name, ok, report, seconds)."""
    name, svg, out, extra = job
    buf = io.StringIO()
    started = time.perf_counter()
    ok = True
    try:
        with contextlib.redirect_stdout(buf):
            svg2render.main([str(svg), "-o", str(out), *extra])
    except SystemExit as exc:
        ok = exc.code in (0, None)
    except Exception as exc:  # noqa: BLE001 - report, don't kill the batch
        buf.write(f"error: {exc}\n")
        ok = False
    return name, ok, buf.getvalue(), time.perf_counter() - started


def field(report, key):
    for line in report.splitlines():
        if line.startswith(key):
            return line[len(key):].strip()
    return ""


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Render every <board>/board.svg under a configs folder.",
        epilog="Flags after '--' are passed on to svg2render.py.")
    ap.add_argument("configs", nargs="?", default=DEFAULT_CONFIGS,
                    help=f"folder of board configs (default {DEFAULT_CONFIGS})")
    ap.add_argument("-o", "--out", default=str(Path(__file__).parent / "renders"),
                    help="output folder (default: renders/ next to the scripts)")
    ap.add_argument("-j", "--jobs", type=int, default=os.cpu_count() or 1,
                    help="parallel renders (default: one per CPU)")
    ap.add_argument("--size", default="1600xauto",
                    help="image size, WxH (default 1600xauto: the width is "
                         "fixed, the height follows each board's aspect)")
    ap.add_argument("--bg", choices=("transparent", "gradient"),
                    default="transparent",
                    help="image background (default: transparent)")
    ap.add_argument("--skip", nargs="*", default=list(DEFAULT_SKIP),
                    help="board names to leave out")
    ap.add_argument("--ext", default="png",
                    help="output extension (default png; use webp for WebP)")
    ap.add_argument("--out-name", default="{board}",
                    help="output file stem, {board} expands to the board name "
                         "(default {board})")
    ap.add_argument("--per-board", action="store_true",
                    help="write into each <board>/ folder instead of -o")
    ap.add_argument("--list", action="store_true", help="only list what would run")
    raw = list(sys.argv[1:] if argv is None else argv)
    if "--" in raw:  # everything after the separator belongs to svg2render
        cut = raw.index("--")
        raw, extra = raw[:cut], raw[cut + 1:]
    else:
        raw, extra = raw, []
    args = ap.parse_args(raw)
    extra = ["--bg", args.bg, *extra]
    if args.size:
        extra = ["--size", args.size, *extra]

    root = Path(args.configs).expanduser()
    if not root.is_dir():
        ap.error(f"not a folder: {root}")
    names = sorted(p.name for p in root.iterdir()
                   if (p / "board.svg").is_file() and p.name not in args.skip)
    if not names:
        ap.error(f"no <board>/board.svg found in {root}")
    if args.list:
        print("\n".join(names))
        return 0

    out = Path(args.out).expanduser()
    if not args.per_board:
        out.mkdir(parents=True, exist_ok=True)

    def output_for(name):
        stem = args.out_name.replace("{board}", name)
        if args.per_board:
            return root / name / f"{stem}.{args.ext}"
        return out / f"{stem}.{args.ext}"

    jobs = [(name, root / name / "board.svg", output_for(name), extra)
            for name in names]

    started = time.perf_counter()
    results = []
    if args.jobs > 1 and len(jobs) > 1:
        with futures.ProcessPoolExecutor(max_workers=args.jobs) as pool:
            for result in futures.as_completed([pool.submit(render_one, j)
                                                for j in jobs]):
                results.append(result.result())
    else:
        results = [render_one(j) for j in jobs]
    elapsed = time.perf_counter() - started

    width = max(len(name) for name, *_ in results)
    failed = [r for r in results if not r[1]]
    for name, ok, report, secs in sorted(results):
        parts = field(report, "parts")
        size = field(report, "size")
        print(f"{'ok  ' if ok else 'FAIL'}  {name:{width}s}  {parts:44s} "
              f"{size:26s} {secs:5.2f}s")
    for name, ok, report, _ in failed:
        print(f"\n--- {name} ---\n{report.rstrip()}")

    where = root if args.per_board else out
    print(f"\n{len(results) - len(failed)}/{len(results)} rendered in "
          f"{elapsed:.1f}s -> {where}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())

"""Screenshot + element list for the Linux desktop walker.

Usage: python3 qa/harness/desktop/screen.py qa/results/desktop-linux NN

The PNG is scaled down (max 1280 px wide) to keep model tokens sane. Positions
printed below are SCREEN pixels, ready for `xdotool mousemove X Y click 1`.

Two sources feed the element list: the AT-SPI tree (when WebKit exposes it) and
Tesseract OCR over the full-size screenshot. OCR is the fallback that makes the
desktop lane usable when AT-SPI returns nothing; it gives text labels and
centres, not roles.
"""
import csv
import io
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

try:
    from PIL import Image, ImageOps
except Exception:  # Pillow is installed by the workflow
    Image = None
    ImageOps = None

out = Path(sys.argv[1])
nn = sys.argv[2]
out.mkdir(parents=True, exist_ok=True)
raw = out / f"{nn}-raw.png"

shot = subprocess.run(["scrot", "-o", str(raw)], capture_output=True, text=True)
if shot.returncode != 0 or not raw.exists():
    subprocess.run(["import", "-window", "root", str(raw)], capture_output=True, text=True)
if not raw.exists():
    print(f"::error::screenshot failed: {shot.stderr.strip()[:300]}")
    sys.exit(1)

w, h = 0, 0
factor = 1.0
if Image is not None:
    img = Image.open(raw).convert("RGB")
    w, h = img.size
    target = min(1280, w)
    factor = w / target
    if target != w:
        img = img.resize((target, round(h / factor)), Image.Resampling.LANCZOS)
    img.save(out / f"{nn}.png")
else:
    shutil.copyfile(raw, out / f"{nn}.png")

if not w or not h:
    try:
        geo = subprocess.run(["xdotool", "getdisplaygeometry"], capture_output=True, text=True).stdout.split()
        w, h = int(geo[0]), int(geo[1])
    except Exception:
        w, h = 1920, 1080
print(f"screenshot: {out}/{nn}.png ({w}x{h} screen; image scaled by {factor:.3f}; "
      f"positions printed below are SCREEN pixels)")

log = os.environ.get("DESKTOP_ACTION_LOG")
if log:
    with open(log, "a", encoding="utf-8") as fh:
        fh.write(f"{nn}\tscreenshot\n")

# ----- OCR over the full-size image, before it is deleted ------------------
ocr_lines = []
ocr_path = raw
ocr_tmp = None
ocr_scale = 1
try:
    lang = os.environ.get("TESSERACT_LANG", "eng")
    if Image is not None:
        gray = Image.open(raw).convert("L")
        small = gray.resize((32, 32))
        if sum(small.getdata()) / 1024 < 110:  # dark UI: invert for Tesseract
            gray = ImageOps.invert(gray)
        if w < 2200:  # UI text is small at 1080p; 2x helps Tesseract a lot
            ocr_scale = 2
            gray = gray.resize((w * 2, h * 2), Image.Resampling.LANCZOS)
        ocr_tmp = out / f"{nn}-ocr.png"
        gray.save(ocr_tmp)
        ocr_path = ocr_tmp
    ts = subprocess.run(["tesseract", str(ocr_path), "stdout", "-l", lang, "--psm", "6", "tsv"],
                        capture_output=True, text=True, timeout=90).stdout
    groups = {}
    for row in csv.DictReader(io.StringIO(ts), delimiter="\t"):
        if row.get("level") != "5" or not (row.get("text") or "").strip():
            continue
        try:
            conf = float(row.get("conf", "-1"))
        except ValueError:
            continue
        if conf < 35:
            continue
        key = (row["block_num"], row["par_num"], row["line_num"])
        b = groups.setdefault(key, {"x1": 10**9, "y1": 10**9, "x2": 0, "y2": 0, "words": []})
        x, y = int(row["left"]) // ocr_scale, int(row["top"]) // ocr_scale
        ww, hh = int(row["width"]) // ocr_scale, int(row["height"]) // ocr_scale
        b["x1"], b["y1"] = min(b["x1"], x), min(b["y1"], y)
        b["x2"], b["y2"] = max(b["x2"], x + ww), max(b["y2"], y + hh)
        b["words"].append(row["text"].strip())
    for b in groups.values():
        text = " ".join(b["words"]).strip()
        if not text:
            continue
        cx, cy = (b["x1"] + b["x2"]) // 2, (b["y1"] + b["y2"]) // 2
        if not (0 <= cx <= w and 0 <= cy <= h):
            continue
        ocr_lines.append({"text": text[:120], "x": b["x1"], "y": b["y1"],
                          "w": b["x2"] - b["x1"], "h": b["y2"] - b["y1"],
                          "cx": cx, "cy": cy})
except Exception as e:
    print(f"OCR unavailable: {type(e).__name__}: {e}")
if ocr_tmp is not None:
    ocr_tmp.unlink(missing_ok=True)

# ----- AT-SPI tree ---------------------------------------------------------
elements = []
seen = set()


def add(role, name, x, y, ww, hh):
    if not name or ww <= 0 or hh <= 0:
        return
    if not (0 <= x < w and 0 <= y < h):
        return
    key = (role, name, x, y)
    if key in seen:
        return
    seen.add(key)
    elements.append({"role": role, "name": name[:120],
                     "x": int(x), "y": int(y), "w": int(ww), "h": int(hh),
                     "cx": int(x + ww / 2), "cy": int(y + hh / 2)})


def walk(acc, depth=0):
    if len(elements) >= 250 or depth > 25:
        return
    try:
        role = acc.getRoleName() or ""
        name = (acc.name or "").strip()
        ext = acc.getExtents(0)  # pyatspi.DESKTOP_COORDS
        add(role, name, ext.x, ext.y, ext.width, ext.height)
        for i in range(acc.childCount):
            walk(acc.getChildAtIndex(i), depth + 1)
    except Exception:
        return


try:
    import pyatspi

    desktop = pyatspi.Registry.getDesktop(0)
    found = False
    for app in desktop:
        try:
            if "myne" in (app.name or "").lower():
                found = True
                for i in range(app.childCount):
                    walk(app.getChildAtIndex(i))
        except Exception:
            continue
    if not found:
        for app in desktop:
            try:
                for i in range(app.childCount):
                    frame = app.getChildAtIndex(i)
                    if "myne" in (frame.name or "").lower():
                        found = True
                        walk(frame)
            except Exception:
                continue
    if not found:
        print("AT-SPI: no Myne application found")
except Exception as e:
    print(f"AT-SPI unavailable: {type(e).__name__}: {e}")

ROLES = {"push button", "toggle button", "entry", "text", "link", "check box",
         "radio button", "combo box", "tab", "menu item", "page tab", "label",
         "document web", "list item", "table cell", "slider"}
visible = [e for e in elements if e["role"] in ROLES]
for e in visible[:120]:
    print(f"- {e['role']} \"{e['name'][:60]}\" centre=({e['cx']},{e['cy']}) box=({e['x']},{e['y']},{e['w']},{e['h']})")
if ocr_lines:
    print(f"OCR ({len(ocr_lines)} text lines):")
    for e in ocr_lines[:120]:
        print(f"- text \"{e['text']}\" centre=({e['cx']},{e['cy']}) box=({e['x']},{e['y']},{e['w']},{e['h']})")
elif not visible:
    print("no element list; use the screenshot")

(out / f"{nn}.json").write_text(json.dumps({"screen": [w, h], "scale": factor,
                                            "elements": visible, "ocr": ocr_lines},
                                           ensure_ascii=False, indent=1))
raw.unlink(missing_ok=True)

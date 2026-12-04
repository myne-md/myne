"""Accessibility check of one screen, printed under the element list by screen.py.

Flags three things a screen reader user or a shaky thumb runs into:
- controls with no name (nothing for TalkBack or VoiceOver to read out),
- touch targets under the platform minimum: 48 dp on Android, 44 pt on iOS,
- on Android, controls the open keyboard covers: a laid-out control below the
  keyboard's top edge cannot be tapped and cannot be seen.
Elements cut by the edge of a scrolling list or of the screen are skipped,
and so are big containers, keyboards and system switches. Returns one line,
or None when the screen passes."""
import re

MAX_LISTED = 4


def _line(noname, small, unit, minimum, covered=None):
    parts = []
    if noname:
        at = " ".join(f"({x},{y})" for x, y in noname[:MAX_LISTED])
        more = f" and {len(noname) - MAX_LISTED} more" if len(noname) > MAX_LISTED else ""
        parts.append(f"{len(noname)} control{'s' if len(noname) > 1 else ''} with no name at {at}{more}")
    if small:
        quoted = ['"%s" ' % n if n else "" for n, _, _, _, _ in small[:MAX_LISTED]]
        at = ", ".join(f"{q}{w}x{h} {unit} at ({x},{y})" for q, (_, w, h, x, y) in zip(quoted, small[:MAX_LISTED]))
        more = f" and {len(small) - MAX_LISTED} more" if len(small) > MAX_LISTED else ""
        parts.append(f"{len(small)} touch target{'s' if len(small) > 1 else ''} under {minimum} {unit}: {at}{more}")
    if covered:
        quoted = ['"%s" ' % n if n else "" for n, _, _ in covered[:MAX_LISTED]]
        at = ", ".join(f"{q}at ({x},{y})" for q, (_, x, y) in zip(quoted, covered[:MAX_LISTED]))
        more = f" and {len(covered) - MAX_LISTED} more" if len(covered) > MAX_LISTED else ""
        parts.append(f"{len(covered)} control{'s' if len(covered) > 1 else ''} below the open keyboard: {at}{more}")
    if not parts:
        return None
    return "accessibility check (confirm on the screenshot): " + "; ".join(parts)


def _cut(box, frames, small_is_height):
    """True if box touches or crosses the edge of one of frames (scroll areas, screen) along its small side."""
    x1, y1, x2, y2 = box
    for fx1, fy1, fx2, fy2 in frames:
        if small_is_height and (y1 <= fy1 or y2 >= fy2):
            return True
        if not small_is_height and (x1 <= fx1 or x2 >= fx2):
            return True
    return False


# ---------- Android: uiautomator dump ----------

def _bounds(n):
    b = re.findall(r"-?\d+", n.get("bounds", ""))
    return tuple(map(int, b)) if len(b) == 4 else None


def _name(n):
    for m in n.iter("node"):
        t = (m.get("text") or "").strip() or (m.get("content-desc") or "").strip()
        if t:
            return t
    return ""


# A software keyboard is a window of its own in the uiautomator dump, and it says
# so in its package (Gboard is `com.google.android.inputmethod.latin`, SwiftKey
# `com.touchtype.swiftkey`) or in its class (`android.inputmethodservice.*`).
# What it never does is use the app's own package, which is what lets the check
# below tell an app control from a key.
KEYBOARD_MARKERS = ("inputmethod", "keyboard", "swiftkey")


def _is_keyboard(n):
    """True when the node belongs to the open keyboard rather than to the app."""
    for attr in ("package", "class", "resource-id"):
        value = (n.get(attr) or "").lower()
        if any(marker in value for marker in KEYBOARD_MARKERS):
            return True
    return False


def _keyboard_top(root):
    """Top edge of the keyboard window in the tree, or None when no keyboard is open.

    A dump with no keyboard window in it answers None rather than guessing a
    height: the check below can only report what the tree shows, and a guessed
    keyboard would flag correct screens as covered."""
    tops = []
    for n in root.iter("node"):
        b = _bounds(n)
        if b and _is_keyboard(n):
            tops.append(b[1])
    return min(tops) if tops else None


def android(root, density, w, h):
    """root: <hierarchy> element of `uiautomator dump`; density: dpi from `wm density`; w, h: screen in pixels."""
    noname, small, covered, seen = [], [], [], set()
    screen = (0, 0, w, h)
    keyboard_top = _keyboard_top(root)

    def visit(n, scrolls, keyboard):
        b = _bounds(n)
        is_keyboard = keyboard or _is_keyboard(n)
        if b and n.get("scrollable") == "true":
            scrolls = scrolls + [b]
        active = n.get("clickable") == "true" or n.get("long-clickable") == "true" or n.get("checkable") == "true"
        if b and active and n.get("enabled") != "false":
            x1, y1, x2, y2 = b
            if x2 > x1 and y2 > y1 and (b, "a") not in seen:
                seen.add((b, "a"))
                cx, cy = (x1 + x2) // 2, (y1 + y2) // 2
                name = _name(n)
                big = (x2 - x1) * (y2 - y1) > 0.4 * w * h
                if not name and not big:
                    noname.append((cx, cy))
                wdp, hdp = round((x2 - x1) * 160 / density), round((y2 - y1) * 160 / density)
                if min(wdp, hdp) < 48 and not _cut(b, scrolls + [screen], hdp <= wdp):
                    small.append((name[:30], wdp, hdp, cx, cy))
                # A control laid out WHOLLY under the open keyboard is drawn where
                # nothing can reach it. The 2026-12-03 pilot had this measurement
                # and no check: the Undo bar sat at y 2283-2399 on a 2400px screen
                # while the keyboard started at y 1490. Keys are the keyboard, and
                # content inside a scroll area is reachable by scrolling, so
                # neither is an app control left under the keys.
                if keyboard_top is not None and not is_keyboard and not scrolls and not big and y1 >= keyboard_top:
                    covered.append((name[:30], cx, cy))
        for c in n:
            if c.tag == "node":
                visit(c, scrolls, is_keyboard)

    for top in root:
        if top.tag == "node":
            visit(top, [], False)
    return _line(noname, small, "dp", 48, covered)


# ---------- iOS: `axe describe-ui` ----------

ACTIVE = ("Button", "Link", "Tab", "Switch", "Slider", "Cell", "MenuItem", "Stepper", "SegmentedControl")
SCROLLING = ("ScrollView", "Table", "CollectionView", "List", "WebView")


def _ios_kind(n):
    return (n.get("type") or n.get("role_description") or "").strip()


def _ios_name(n):
    label = (n.get("AXLabel") or n.get("title") or "").strip()
    if label:
        return label
    for c in n.get("children") or []:
        if isinstance(c, dict):
            label = _ios_name(c)
            if label:
                return label
    return ""


def ios(tree, wpt, hpt):
    """tree: JSON of `axe describe-ui`; wpt, hpt: screen size in points."""
    noname, small, seen = [], [], set()
    screen = (0, 0, wpt, hpt)

    def visit(n, scrolls):
        if isinstance(n, list):
            for c in n:
                visit(c, scrolls)
            return
        if not isinstance(n, dict):
            return
        kind = _ios_kind(n)
        if "Keyboard" in kind or kind == "Key":
            return
        f = n.get("frame") or {}
        box = None
        if f.get("width", 0) > 0 and f.get("height", 0) > 0:
            box = (f["x"], f["y"], f["x"] + f["width"], f["y"] + f["height"])
        if box and kind in SCROLLING:
            scrolls = scrolls + [box]
        if box and kind in ACTIVE and n.get("enabled", True) is not False:
            x1, y1, x2, y2 = box
            cx, cy = round((x1 + x2) / 2), round((y1 + y2) / 2)
            on_screen = 0 <= cx <= wpt and 0 <= cy <= hpt
            if on_screen and (cx, cy, kind) not in seen:
                seen.add((cx, cy, kind))
                name = _ios_name(n)
                big = (x2 - x1) * (y2 - y1) > 0.4 * wpt * hpt
                if not name and not big:
                    noname.append((cx, cy))
                wd, hd = round(x2 - x1), round(y2 - y1)
                if kind not in ("Switch", "Cell", "Slider") and min(wd, hd) < 44 \
                        and not _cut(box, scrolls + [screen], hd <= wd):
                    small.append((name[:30], wd, hd, cx, cy))
        visit(n.get("children") or [], scrolls)

    visit(tree, [])
    return _line(noname, small, "pt", 44)


# ---------- Web: the element list of scripts/web/browser.py ----------

def web(elements, w, h):
    """elements: dicts with kind, name, x, y, w, h, inline (CSS px); w, h: viewport in CSS px.
    Targets under 24 px follow WCAG 2.5.8; links inside a line of text are left out, as it allows."""
    noname, small = [], []
    screen = (0, 0, w, h)
    for e in elements:
        if e["kind"] not in ("button", "field"):
            continue
        box = (e["x"], e["y"], e["x"] + e["w"], e["y"] + e["h"])
        cx, cy = round(e["x"] + e["w"] / 2), round(e["y"] + e["h"] / 2)
        if not e["name"] and e["w"] * e["h"] <= 0.4 * w * h:
            noname.append((cx, cy))
        wd, hd = round(e["w"]), round(e["h"])
        if min(wd, hd) < 24 and not e.get("inline") and not _cut(box, [screen], hd <= wd):
            small.append((e["name"][:30], wd, hd, cx, cy))
    return _line(noname, small, "px", 24)

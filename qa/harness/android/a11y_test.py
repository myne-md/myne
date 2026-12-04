"""Tests for the IME-occlusion half of a11y.py, over pure uiautomator fixtures.

WHY THESE EXIST. The check is the regression evidence for a defect a screenshot
found and no assertion caught: on Android the app's own chrome stays laid out
under an open keyboard, so a control the walker can see in the tree cannot be
seen or tapped on the phone (the Undo bar at y 2283-2399 while the keyboard
starts at y 1490, screen 2400px tall). The measurements were in the dump and
nothing read them. These fixtures are the read.

The tree needs no emulator and no Pillow, so this runs in the plan job.

Run with: python3 -m unittest discover -s qa/harness/android -p '*_test.py'
"""
import sys
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import a11y  # noqa: E402

APP = "md.myne.mobile"
GBOARD = "com.google.android.inputmethod.latin"
# Pixel 7: 420 dpi, 1080x2400, and the keyboard top the pilot measured.
DENSITY, WIDTH, HEIGHT = 420, 1080, 2400
KEYBOARD_TOP = 1490

# A real control: named, enabled, big enough for the 48 dp floor (500x300 px is
# 190x114 dp at 420 dpi) and small enough not to be read as a container.
UNDO = "[100,2000][600,2300]"
ABOVE = "[100,200][600,500]"


def node(text="", bounds="", package=APP, cls="android.widget.Button", clickable=True, resource_id=""):
    """One uiautomator node carrying the attributes a11y.py reads."""
    return (
        f'<node text="{text}" resource-id="{resource_id}" class="{cls}" package="{package}"'
        f' content-desc="" clickable="{"true" if clickable else "false"}" scrollable="false"'
        f' enabled="true" bounds="{bounds}" />'
    )


def group(children, bounds="", scrollable=False, package=APP, cls="android.widget.FrameLayout"):
    """A container: the thing a node's `scrollable` flag or a keyboard window looks like."""
    return (
        f'<node text="" resource-id="" class="{cls}" package="{package}" content-desc=""'
        f' clickable="false" scrollable="{"true" if scrollable else "false"}" enabled="true"'
        f' bounds="{bounds}">{children}</node>'
    )


def keyboard():
    """Gboard's own window, from KEYBOARD_TOP down, with two tappable keys in it."""
    keys = "".join(
        node(text=key, bounds=box, package=GBOARD, resource_id=f"{GBOARD}:id/key")
        for key, box in (("q", "[0,1600][150,1850]"), ("w", "[150,1600][300,1850]"))
    )
    return group(keys, bounds=f"[0,{KEYBOARD_TOP}][{WIDTH},{HEIGHT}]", package=GBOARD,
                 cls="android.inputmethodservice.SoftInputView")


def hierarchy(*parts):
    return ET.fromstring('<hierarchy rotation="0">' + "".join(parts) + "</hierarchy>")


def check(*parts):
    return a11y.android(hierarchy(*parts), DENSITY, WIDTH, HEIGHT)


class TheOpenKeyboardCoversAControl(unittest.TestCase):
    def test_a_control_under_the_keyboard_is_named(self):
        line = check(node("Save note", ABOVE), node("Undo", UNDO), keyboard())
        self.assertEqual(
            line,
            'accessibility check (confirm on the screenshot): '
            '1 control below the open keyboard: "Undo" at (350,2150)',
        )

    def test_controls_above_the_keyboard_pass(self):
        self.assertIsNone(check(node("Save note", ABOVE), keyboard()))

    def test_no_keyboard_in_the_tree_passes(self):
        # Nothing to derive a keyboard top from, so nothing can be under it. A
        # guessed height here would flag a correct screen.
        self.assertIsNone(check(node("Save note", ABOVE), node("Undo", UNDO)))

    def test_a_control_inside_a_scroll_area_passes(self):
        # Reachable by scrolling, so not covered: the rule is about chrome the
        # layout pins under the keys, not about content longer than the screen.
        scroller = group(node("Note row", "[100,2000][600,2300]"), bounds=f"[0,1200][{WIDTH},{HEIGHT}]",
                         scrollable=True)
        self.assertIsNone(check(node("Save note", ABOVE), scroller, keyboard()))


if __name__ == "__main__":
    unittest.main()

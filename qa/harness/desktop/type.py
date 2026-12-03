"""Type text into the focused desktop control.

Usage: python3 qa/harness/desktop/type.py "text"
ASCII goes through xdotool; non-ASCII goes through the clipboard + Ctrl+V,
because XTEST keysyms do not cover Arabic/Turkish reliably. A newline is
entered as Return.
"""
import subprocess
import sys

text = sys.argv[1] if len(sys.argv) > 1 else ""
if text.isascii():
    for i, part in enumerate(text.split("\n")):
        if i:
            subprocess.run(["xdotool", "key", "Return"], check=False)
        if part:
            subprocess.run(["xdotool", "type", "--clearmodifiers", "--delay", "20", part], check=False)
else:
    subprocess.run(["xclip", "-selection", "clipboard"], input=text.encode("utf-8"), check=False)
    subprocess.run(["xdotool", "key", "ctrl+v"], check=False)
print("typed")

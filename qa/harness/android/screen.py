"""Screenshot of the emulator + list of visible elements.
Usage: python3 qa/harness/android/screen.py qa/results/android <NN>
Saves <dir>/<NN>.png at HALF size (cheaper to read) and prints each element
with its centre in REAL screen pixels, ready for `adb shell input tap X Y`.
Also prints crashes logged since the previous call, and an accessibility check
(controls with no name, touch targets under 48 dp, controls under the keyboard)
when the screen fails it."""
import io, os, re, subprocess, sys
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import a11y  # noqa: E402
import color_filter  # noqa: E402

# What is printed from the crash evidence.
#
# THE RULE, and why it is not a fixed number of head lines: a native tombstone's
# header (fingerprint, `pid:`/`tid:`/name, `signal 6 (SIGABRT)`, `Abort message`,
# `Process uptime`) runs 9 to 24 lines, so `#00` can start at line 24. A head of 8
# kept four lines of fingerprint and dropped the signal and the first frames: that
# is how myne-md/myne#123 was filed as "cause unknown" on 2026-12-03, and the QA
# artifact from run 47018587994 shows the defect again. So the head is wider AND
# every line that names a panic is kept wherever it sits. The tail stays for where
# it died. Everything is bounded by CRASH_MAX, because a tombstone with a long
# backtrace is not a reason to print it whole.
CRASH_HEAD = 40
CRASH_TAIL = 15
CRASH_MAX = 160
CRASH_MARK = re.compile(r"\bsignal\b|abort message|\bpid:|\btid:|backtrace|#\d\d", re.IGNORECASE)

# The app's own crash record, read before the buffers are cleared.
#
# `crash_record::install` (mobile/src-tauri/src/crash_record/record.rs) hooks the
# panic and writes `crash.log` holding `# location: file:line:col`. A logcat
# tombstone cannot give that line: its frames are stripped in a release build. The
# directory is `app_log_dir()`, which on Android is the app-data dir with `logs`
# joined onto it (`PathPlugin.getConfigDir` returns the data dir, then tauri appends
# `logs`; mobile/src-tauri/src/crash_record/mod.rs), so it is
# `<app data>/files/logs`.
# `run-as` reads a debug build's private directory without root and starts at the
# PACKAGE ROOT (`/data/data/md.myne.mobile`), which holds `files/`, `cache/` and
# `shared_prefs/`, NOT inside the log directory. The path below is relative to that
# root, so it carries `files/` itself: `logs/crash.log` reads a path that never
# exists, and the diagnostic half prints nothing at all.
PACKAGE = "md.myne.mobile"
CRASH_RECORD = "files/logs/crash.log"
CRASH_RECORD_MAX_LINES = 20


def adb(*a, raw=False):
    r = subprocess.run(["adb", *a], capture_output=True, timeout=60)
    return r.stdout if raw else r.stdout.decode("utf-8", "replace")


def adb_run(*a):
    """One adb call with its exit status and stderr, for a command that may fail."""
    r = subprocess.run(["adb", *a], capture_output=True, timeout=60)
    return (
        r.returncode,
        r.stdout.decode("utf-8", "replace"),
        r.stderr.decode("utf-8", "replace"),
    )


def crash_lines(buffers):
    """Log lines from `buffers`, in arrival order, once each.

    The three buffers overlap: the crash buffer repeats AndroidRuntime's own
    lines, so a line seen in an earlier buffer is dropped rather than printed
    twice. Blank lines and logcat's `--------- beginning of ...` separators carry
    nothing for a reader."""
    seen, out = set(), []
    for text in buffers:
        for line in text.splitlines():
            line = line.rstrip()
            if not line.strip() or line.startswith("-----") or line in seen:
                continue
            seen.add(line)
            out.append(line)
    return out


def kept_indices(lines):
    """The index of every line the crash report keeps, in order.

    Kept: the first CRASH_HEAD lines (the fingerprint and the context around the
    header), the last CRASH_TAIL (where it died), and every line matching
    CRASH_MARK wherever it sits, so a header longer than CRASH_HEAD still yields
    its signal, abort message, pid/tid and first frames."""
    keep = set(range(min(CRASH_HEAD, len(lines))))
    keep.update(range(max(0, len(lines) - CRASH_TAIL), len(lines)))
    keep.update(i for i, line in enumerate(lines) if CRASH_MARK.search(line))
    return sorted(keep)


def crash_report(lines):
    """The crash evidence: the head, the tail, every marked line, counted gaps.

    The gaps count what is not printed, which is why the output stays bounded:
    at most CRASH_MAX evidence lines plus the gap markers, and when the selection
    is larger than that the cap trims from the MIDDLE so both ends survive."""
    if not lines:
        return ""
    keep = kept_indices(lines)
    if len(keep) > CRASH_MAX:
        keep = keep[: CRASH_MAX - CRASH_TAIL] + keep[-CRASH_TAIL:]
    out, prev = [], 0
    for i in keep:
        if i > prev:
            out.append(f"... {i - prev} line(s) not shown ...")
        out.append(lines[i])
        prev = i + 1
    if prev < len(lines):
        out.append(f"... {len(lines) - prev} line(s) not shown ...")
    return "\n".join(out)


def crash_record(run=None):
    """The app's own crash record as a labelled block, or "" when there is none.

    A missing record is not an error: it is the normal state of a run where
    nothing panicked, so nothing is printed. A read that FAILS (no `run-as`, a
    device that dropped) prints one bounded line, because a silent failure there
    would read as "no crash" and is the mistake this report exists to avoid.

    The content is bounded too: the hook writes five lines, and a record that one
    day grows must not turn into a second unbounded dump.

    The record is NOT cleared after reading. It is the app's own state, the user
    surface offers the clear, and a harness that deleted the one artefact naming
    the panic would defeat the reason it is read. A record survives more than one
    screenshot, so it may print twice; that is cheaper than losing it."""
    run = run or adb_run
    status, out, err = run("shell", "run-as", PACKAGE, "cat", CRASH_RECORD)
    if status == 0:
        text = out.rstrip("\n")
        if not text:
            return ""
        lines = text.splitlines()
        clipped = [line[:300] for line in lines[:CRASH_RECORD_MAX_LINES]]
        if len(lines) > CRASH_RECORD_MAX_LINES:
            clipped.append(f"... {len(lines) - CRASH_RECORD_MAX_LINES} line(s) not shown ...")
        return "APP CRASH RECORD (crash.log, written by the app's panic hook):\n" + "\n".join(clipped)
    # `adb shell` merges the remote stderr into stdout, so the reason can arrive
    # in either stream.
    merged = [line.strip() for line in (out + "\n" + err).splitlines() if line.strip()]
    if any("No such file" in line or "Not a directory" in line for line in merged):
        return ""  # no record yet: nothing crashed, or the app was reinstalled
    reason = merged[0][:200] if merged else "exit status %d" % status
    return "APP CRASH RECORD: read failed, so a panic there left nothing to read: " + reason


def elements(root, w, h):
    """Visible elements of a uiautomator tree, one formatted line each, in real screen pixels."""
    out = []
    for n in root.iter("node"):
        text = " ".join((n.get("text") or "").split())
        desc = " ".join((n.get("content-desc") or "").split())
        edit = n.get("class", "").endswith("EditText")
        b = re.findall(r"-?\d+", n.get("bounds", ""))
        if not (text or desc or edit) or len(b) != 4:
            continue
        x1, y1, x2, y2 = map(int, b)
        if x2 <= x1 or y2 <= y1:
            continue
        cx, cy = (x1 + x2) // 2, (y1 + y2) // 2
        if not (0 <= cx <= w and 0 <= cy <= h):
            continue
        kind = "field" if edit else ("button" if n.get("clickable") == "true" else "text")
        out.append(f'- {kind} "{(text or desc)[:70]}" centre=({cx},{cy})')
    return out


def main(argv=None):
    from PIL import Image

    args = sys.argv[1:] if argv is None else argv
    out, nn = Path(args[0]), args[1]
    out.mkdir(parents=True, exist_ok=True)
    png = adb("exec-out", "screencap", "-p", raw=True)
    png = png[png.find(b"\x89PNG"):] if b"\x89PNG" in png else png  # foldables print a warning first
    img = color_filter.apply(Image.open(io.BytesIO(png)).convert("RGB"))
    w, h = img.size
    img.resize((w // 2, h // 2)).save(out / f"{nn}.png")
    print(f"screenshot: {out}/{nn}.png (screen {w}x{h}; image is half size: multiply positions read on it by 2)")
    # Out of the shared storage: the app could show it in a file picker, and a path that picks it would not replay
    adb("shell", "uiautomator", "dump", "/data/local/tmp/ui.xml")
    xml = adb("exec-out", "cat", "/data/local/tmp/ui.xml")
    try:
        root = ET.fromstring(xml[xml.find("<"):])
    except ET.ParseError:
        root = ET.Element("hierarchy")
    try:  # kept for upstream's scripts/ecr_trace.py; this lane sets no ECR_* variable, so it is inert here
        (out / f"{nn}.xml").write_text(xml[xml.find("<"):] if "<" in xml else "", encoding="utf-8")
        log = os.environ.get("ECR_ACTION_LOG")
        if log:
            with open(log, "a", encoding="utf-8") as f:
                f.write(f"0\tscreen\t{out / (nn + '.xml')}\t{w}\t{h}\n")
    except Exception:  # noting the screen must never break seeing it
        pass
    for line in elements(root, w, h):
        print(line)
    try:
        memo = Path(os.environ.get("RUNNER_TEMP", "/tmp")) / "density_dpi"
        if not memo.exists():
            dpi = re.findall(r"\d+", adb("shell", "wm", "density"))
            memo.write_text(dpi[-1] if dpi else "160")  # last one = override, if any
        check = a11y.android(root, int(memo.read_text()), w, h)
        if check:
            print(check)
    except Exception:  # the check must never break seeing the screen
        pass
    # Read every buffer BEFORE clearing them: a Rust panic reaches logcat on
    # RustStdoutStderr and nowhere else, and the tombstone's own signal and abort
    # message are only in the crash buffer. The app's own record is read first,
    # and holds the panic LOCATION that no buffer carries.
    record = crash_record()
    if record:
        print(record)
    lines = crash_lines([
        adb("logcat", "-d", "-b", "crash"),
        adb("logcat", "-d", "AndroidRuntime:E", "ReactNativeJS:E", "*:S"),
        adb("logcat", "-d", "-s", "RustStdoutStderr"),
    ])
    adb("logcat", "-c")
    if lines:
        print(
            f"ERRORS SINCE LAST SCREENSHOT (first {CRASH_HEAD} and last {CRASH_TAIL} lines, "
            f"plus every signal/abort/pid/tid/backtrace/#NN line, capped at {CRASH_MAX}):\n"
            + crash_report(lines)
        )


if __name__ == "__main__":
    main()

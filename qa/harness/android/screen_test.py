"""Tests for the crash half of screen.py, over synthetic tombstones.

WHY THESE EXIST. myne-md/myne#123 is a native crash whose cause cannot be named
from the QA evidence. The harness kept the first 8 lines of the crash buffer and
the last 15, with a counted gap between them, and a tombstone's header is 9 to 24
lines long: the QA artifact from run 47018587994 shows `#00` starting at line 24,
so the fixed head cut the `signal`, the `Abort message` and every frame. The
fixture below is that shape, and these tests are the read that keeps it.

The rule under test, stated once here because the next reader will otherwise
re-tighten it: keep the first CRASH_HEAD lines, the last CRASH_TAIL lines, and
every line matching CRASH_MARK (`signal`, `Abort message`, `pid:`, `tid:`,
`backtrace`, `#NN`) wherever it sits, all bounded by CRASH_MAX.

No emulator, no adb and no Pillow: the fixtures are strings and the record read
takes an injected runner, so this runs in the plan job.

Run with: python3 -m unittest discover -s qa/harness/android -p '*_test.py'
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import screen  # noqa: E402

SIGNAL = "signal 6 (SIGABRT), code -1 (SI_QUEUE), fault addr --------"
ABORT = "Abort message: 'panicked at core/src/plugins/notes/commands.rs:412:9:'"
PID = "pid: 31021, tid: 31144, name: Thread-12  >>> md.myne.mobile <<<"


def registers(count=10):
    """The register dump between the abort message and the backtrace."""
    return [f"    x{i}  0000000000000000  x{i + 1}  0000000000007d6c" for i in range(count)]


def frames(count, start=0):
    """Backtrace frames in debuggerd's shape: `#00 pc ... /libc.so (abort+164)`."""
    return [
        f"      #{i:02d} pc 000000000005c1{i:02d}  /apex/com.android.runtime/lib64/bionic/libc.so (abort+{i})"
        for i in range(start, start + count)
    ]


def tombstone(header=None, frame_count=12):
    """One native tombstone: the header the real crash had, then frames."""
    head = TOMBSTONE_HEADER if header is None else header
    return head + registers() + ["backtrace:"] + frames(frame_count)


# The shape from run 47018587994: fingerprint and pid/tid first, `signal` on line
# 10, the abort message on 11-12, and `#00` on line 24.
TOMBSTONE_HEADER = [
    "*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***",
    "Build fingerprint: 'google/panther/panther:15/AP4A.250105.002/1234567:user/release-keys'",
    "Revision: 'MP1.0'",
    "ABI: 'arm64'",
    "Timestamp: 2025-01-05 12:00:00.000000000+0000",
    "Process uptime: 12s",
    "Cmdline: md.myne.mobile",
    PID,
    "uid: 10234",
    SIGNAL,
    ABORT,
    "    called `Option::unwrap()` on a `None` value'",
]
TOMBSTONE = tombstone()


def line_of(fragment, text):
    """The 1-based line number of the first line of `text` containing `fragment`."""
    lines = text if isinstance(text, list) else text.splitlines()
    return next(i for i, line in enumerate(lines, 1) if fragment in line)


def report_for(text):
    return screen.crash_report(screen.crash_lines([text]))


class ATombstoneHeaderNamesThePanic(unittest.TestCase):
    def test_the_fixture_is_the_shape_the_artifact_showed(self):
        # Guards the fixture, not the code: if this drifts, the tests below stop
        # being evidence about myne-md/myne#123.
        self.assertEqual(line_of("signal 6 (SIGABRT)", TOMBSTONE), 10)
        self.assertEqual(line_of("Abort message", TOMBSTONE), 11)
        self.assertEqual(line_of("#00", TOMBSTONE), 24)

    def test_the_signal_abort_and_pid_survive_the_head(self):
        # The containment assertions ARE the regression: the signal sits on line
        # 10 of this fixture, so the old fixed head of 8 dropped it. Re-running
        # the old code here would only re-test the old code.
        report = report_for("\n".join(TOMBSTONE))
        self.assertIn(SIGNAL, report)
        self.assertIn(ABORT, report)
        self.assertIn(PID, report)

    def test_the_first_frame_survives(self):
        report = report_for("\n".join(TOMBSTONE))
        self.assertIn("#00 pc", report)
        self.assertIn("#01 pc", report)

    def test_a_short_tombstone_is_printed_whole(self):
        # 23 lines: under CRASH_HEAD + CRASH_TAIL, so there is nothing to skip and
        # no gap marker to explain.
        self.assertEqual(report_for("\n".join(TOMBSTONE)), "\n".join(TOMBSTONE))


class AMarkedLineIsKeptWhereverItSits(unittest.TestCase):
    def test_a_signal_below_the_head_is_still_kept(self):
        # A header longer than CRASH_HEAD (a long Abort message, more registers):
        # the mark rule, not the head width, is what keeps the signal.
        noise = [f"01-05 11:59:5{i % 10}.000  1234  1234 I ActivityManager: step {i}" for i in range(50)]
        long_header = TOMBSTONE_HEADER[:9] + [f"    register note {i}" for i in range(40)] + TOMBSTONE_HEADER[9:]
        text = "\n".join(noise + tombstone(header=long_header, frame_count=40))
        self.assertGreater(line_of("signal 6 (SIGABRT)", text), screen.CRASH_HEAD)

        report = report_for(text)
        self.assertIn(SIGNAL, report)
        self.assertIn(ABORT, report)
        self.assertIn(PID, report)
        self.assertIn("backtrace:", report)

    def test_a_frame_deep_in_the_backtrace_is_kept(self):
        # A Rust panic's own frame is rarely #00: it is the marked #NN lines that
        # carry it, and they sit far past any head.
        text = "\n".join(tombstone(frame_count=60))
        report = report_for(text)
        self.assertIn("(abort+0)", report)
        self.assertIn("(abort+55)", report)


class TheReportStaysBounded(unittest.TestCase):
    def test_a_huge_tombstone_is_cut_with_a_counted_gap(self):
        text = "\n".join(tombstone(frame_count=400))
        report = report_for(text)
        self.assertLessEqual(len(report.splitlines()), screen.CRASH_MAX + 5)
        self.assertIn("line(s) not shown", report)

    def test_the_tail_is_kept_from_a_huge_tombstone(self):
        # Where it died is the other half of the evidence, so the cap trims from
        # the middle and never from the end.
        text = "\n".join(tombstone(frame_count=400)) + "\n01-05 12:00:01.000  1234  1234 F DEBUG: last line"
        self.assertTrue(report_for(text).endswith("F DEBUG: last line"))

    def test_the_evidence_names_what_was_dropped(self):
        # A counted gap, not a silent cut: the reader must be able to tell that a
        # line is missing and how many.
        text = "\n".join(tombstone(frame_count=400))
        self.assertRegex(report_for(text), r"\.\.\. \d+ line\(s\) not shown \.\.\.")


class TheRecordTheAppWroteIsRead(unittest.TestCase):
    RECORD = (
        "# myne crash record\n# version: 0.6.0\n# platform: android\n"
        "# at_epoch_seconds: 1767225600\n# location: core/src/plugins/notes/commands.rs:412\n"
    )

    def run_as(self, status=0, out="", err=""):
        calls = []

        def run(*a):
            calls.append(a)
            return status, out, err

        run.calls = calls
        return run

    def test_a_present_record_is_labelled_and_carries_the_location(self):
        run = self.run_as(out=self.RECORD)
        block = screen.crash_record(run)
        self.assertIn("crash.log", block)
        self.assertIn("# location: core/src/plugins/notes/commands.rs:412", block)
        # Read through run-as on the QA package, from the package root it starts in,
        # where the app-data log directory is `files/logs`.
        self.assertEqual(
            run.calls,
            [("shell", "run-as", screen.PACKAGE, "cat", "files/logs/crash.log")],
        )

    def test_a_missing_record_prints_nothing(self):
        # The normal state when nothing panicked: no output, and no error either.
        self.assertEqual(screen.crash_record(self.run_as(err="cat: files/logs/crash.log: No such file or directory")), "")

    def test_a_missing_record_prints_nothing_when_the_streams_are_merged(self):
        # `adb shell` merges the remote stderr into stdout, which is how the
        # message arrives on a real device. Treating that as a failure would print
        # a "read failed" line on every clean run.
        self.assertEqual(screen.crash_record(self.run_as(status=1, out="cat: files/logs/crash.log: No such file or directory\n")), "")

    def test_a_record_with_no_content_prints_nothing(self):
        self.assertEqual(screen.crash_record(self.run_as(out="\n")), "")

    def test_a_failed_read_prints_one_bounded_line(self):
        block = screen.crash_record(self.run_as(status=1, err="error: closed\n" * 40))
        self.assertTrue(block.startswith("APP CRASH RECORD: read failed"))
        self.assertEqual(len(block.splitlines()), 1)
        self.assertLessEqual(len(block), 260)

    def test_a_long_record_is_bounded(self):
        block = screen.crash_record(self.run_as(out="\n".join(f"# line {i}" for i in range(100))))
        self.assertLessEqual(len(block.splitlines()), screen.CRASH_RECORD_MAX_LINES + 2)
        self.assertIn("line(s) not shown", block)


class ACleanScreenStaysQuiet(unittest.TestCase):
    def test_no_buffer_lines_means_no_report(self):
        self.assertEqual(screen.crash_report([]), "")

    def test_a_repeated_line_is_printed_once(self):
        # The crash buffer repeats AndroidRuntime's own lines; a dump that says
        # the same thing twice costs the reader the line that differs.
        lines = screen.crash_lines(["a", "b", "a", "", "--------- beginning of crash", "b"])
        self.assertEqual(lines, ["a", "b"])


if __name__ == "__main__":
    unittest.main()

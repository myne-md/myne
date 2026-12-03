#!/usr/bin/env node
// The agent pre-walk runner: launch one client, hand opencode the curated
// roster items, collect a result file per item.
//
// THIS IS NOT A RELEASE GATE. It never writes `scripts/manual-test-verified.json`,
// never commits and never marks a roster item verified. A human still walks the
// same items before a release, and the report this lane produces is evidence for
// that walk, not a replacement. The test vault is synthetic and disposable.
//
// WHAT IT DOES, in order:
//   1. resolve the curated refs through `qa/agent/plan.mjs` (imported, not
//      shelled out, so its errors are this file's errors);
//   2. write `qa/results/<client>/assignment.json`: the plan items plus the
//      fixture the agent must use;
//   3. launch the app and wait until there is a window or an activity to look
//      at, because an agent that starts against a blank screen reports blanks;
//   4. spawn `opencode run` with a permission list that denies everything and
//      re-allows reading, screenshots on the shell, and writes under
//      `qa/results/` - never `--auto`;
//   5. keep the raw NDJSON and the parsed usage, then fail if the agent touched
//      the working tree.
//
// WHY THE PERMISSIONS ARE A LIST AND NOT A FLAG. opencode's `--auto` approves
// anything not explicitly denied, which is the opposite of what a walker needs:
// the thing being tested is the app, and the tree is the input. The rules below
// are the same shape as myne-md/.github's `review/scripts/classify.mjs`: a
// blanket deny first, then the few exceptions, because the last matching rule
// wins.
//
// Zero dependencies, node built-ins only.
//
// USAGE
//   node qa/agent/run.mjs --client desktop-linux --app /path/Myne.AppImage
//   node qa/agent/run.mjs --client android --app app-debug.apk --model opencode-go/deepseek-v4.1-flash
//   node qa/agent/run.mjs --client android --app app-debug.apk --dry-run

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseRef, readScope, validateScope } from "./plan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

/** The two clients this lane walks. iOS is deliberately absent: no simulator lane here. */
export const PROFILES = {
  "desktop-linux": {
    platform: "Linux desktop AppImage under Xvfb with openbox, de-DE, 1920x1080, one maximised window",
    results: "qa/results/desktop-linux",
  },
  android: {
    platform: "Android x86_64 API 34 emulator, Pixel 7 profile, en-US, gesture navigation",
    results: "qa/results/android",
  },
};

/** The disposable vault every item uses. It protects nothing and is not a secret. */
export const FIXTURE = { vault_name: "QA Vault", password: "myne-test-1234" };

/** Where the permission list sends the agent's writes, relative to the repo root. */
const WRITE_ROOT = "qa/results/*";

/** Shell commands the walker may run: the harness, the drivers, and nothing else. */
const SHELL_ALLOW = [
  // Enumerated on purpose. `adb *` would also allow `adb pull` (host writes
  // outside qa/results) and arbitrary `adb shell` (egress from the emulator),
  // neither of which the post-run `git status` check can see. The screen.py and
  // type.py scripts make their own adb calls internally; only the walker's
  // direct commands need a rule here.
  "adb shell input *",
  "adb shell settings get *",
  "adb shell settings put secure navigation_mode *",
  "adb shell dumpsys window *",
  "adb logcat -d *",
  "python3 qa/harness/android/screen.py *",
  "python3 qa/harness/android/type.py *",
  "python3 qa/harness/desktop/screen.py *",
  "python3 qa/harness/desktop/type.py *",
  "xdotool *",
  "wmctrl *",
  "sleep *",
  "date *",
  "ls *",
  "mkdir *",
];

const DEFAULT_MODEL = "opencode-go/deepseek-v4.1-flash";
const DEFAULT_TIMEOUT_MIN = 90;
const ANDROID_PACKAGE = "md.myne.mobile";

/**
 * What a walk may spend on screenshots: six per item, and never fewer than 120.
 *
 * ONE TOTAL IS THE WRONG SHAPE, and the 2026-12-03 pilot is the measurement: 17
 * items shared 70 screenshots, so four items each spent a dozen on one screen and
 * the walk ran out on its last item, which then became `not_run`. A crash made
 * that worse but did not cause it. The per-item cap in the prompt is the half that
 * stops one item from eating the run; this number is the half that keeps the floor
 * high enough to finish the list, which is why it does not fall below 120 for a
 * short assignment.
 */
export const SCREENSHOTS_PER_ITEM = 6;
export const SCREENSHOT_FLOOR = 120;

/** The screenshot budget for a walk of `itemCount` items. */
export function screenshotBudget(itemCount) {
  return Math.max(SCREENSHOT_FLOOR, itemCount * SCREENSHOTS_PER_ITEM);
}

/** How long to wait for a window or an activity before calling the launch a failure. */
const LAUNCH_TIMEOUT_MS = 120_000;

const FLAGS = new Set(["--client", "--app", "--model", "--timeout-min", "--dry-run"]);

/** The value after a flag, or `null`. */
function flagValue(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 || argv[at + 1] === undefined ? null : argv[at + 1];
}

/** Run a command to completion and return its stdout, stderr and status. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) return { ok: false, stdout: "", stderr: String(result.error.message), status: -1 };
  return {
    ok: result.status === 0,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    status: result.status,
  };
}

/** The last `count` lines of a file, for a failure message that fits a log viewer. */
function tail(path, count = 40) {
  try {
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    return lines.slice(-count).join("\n");
  } catch {
    return "";
  }
}

/** `entry#index` for a ref, the file stem the prompt and the report agree on. */
export function resultStem(ref) {
  const parsed = parseRef(ref);
  return parsed ? `${parsed.entry}__${parsed.index}` : null;
}

/**
 * The assignment document for one client.
 *
 * Items gain `result_file`, so the agent never derives a path and the report
 * never has to guess one: the two read the same field.
 */
export function buildAssignment({ client, plan, now = new Date() }) {
  const profile = PROFILES[client];
  return {
    client,
    platform: profile.platform,
    generated_at: now.toISOString(),
    repo_root: ROOT,
    fixture: FIXTURE,
    items: plan.items.map((item) => {
      const parsed = parseRef(item.ref);
      return {
        ref: item.ref,
        entry: item.entry,
        index: parsed.index,
        title: item.title,
        tier: item.tier,
        advisory: item.advisory,
        estimate_min: item.estimate_min,
        see: item.see,
        result_file: `qa/results/${client}/items/${resultStem(item.ref)}.json`,
      };
    }),
  };
}

/**
 * The permission list, in order: blanket deny, then the exceptions. Last match wins.
 *
 * This is the opencode V2 shape: `permissions`, `shell`, `subagent`. V1 used
 * `permission`, `bash`, `task` (https://opencode.ai/docs/permissions, "V1 uses
 * different field and action names"). The active review kit,
 * myne-md/.github/review/scripts/classify.mjs, passes this same
 * OPENCODE_CONFIG_CONTENT shape; the in-repo scripts/github-review/classify.mjs
 * is the legacy V1 copy and is not the lane that runs on pull requests.
 */
export function permissions() {
  return [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "edit", resource: WRITE_ROOT, effect: "allow" },
    ...SHELL_ALLOW.map((resource) => ({ action: "shell", resource, effect: "allow" })),
  ];
}

/** `qa/agent/prompt.md` with the five placeholders replaced. */
export function renderPrompt({ template, client, assignment }) {
  const replacements = {
    "{{CLIENT}}": client,
    "{{PLATFORM}}": PROFILES[client].platform,
    "{{REPO_ROOT}}": ROOT,
    "{{ASSIGNMENT}}": JSON.stringify(assignment.items, null, 2),
    "{{SCREENSHOT_BUDGET}}": String(screenshotBudget(assignment.items.length)),
    "{{FIXTURE}}": [
      `Vault name \`${FIXTURE.vault_name}\`, password \`${FIXTURE.password}\`.`,
      "Create it at the first item that needs a vault and reuse it from there on;",
      "when an item asks for a throwaway vault, create a new one and do not carry it over.",
    ].join(" "),
  };
  let out = template;
  for (const [token, value] of Object.entries(replacements)) out = out.split(token).join(value);
  return out;
}

// ---------- desktop launch ----------

/** Throwaway HOME and XDG roots, so a walk never reads or writes the runner's own state. */
function desktopEnv(home) {
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    // Extract instead of mounting: the AppImage is not FUSE-mounted on a runner,
    // and a mount failure reads as a launch failure with an unrelated message.
    APPIMAGE_EXTRACT_AND_RUN: "1",
    WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: "1",
    WEBKIT_DISABLE_COMPOSITING_MODE: "1",
    WEBKIT_FORCE_ACCESSIBILITY: "1",
    LIBGL_ALWAYS_SOFTWARE: "1",
    GTK_BACKEND: "x11",
    GDK_BACKEND: "x11",
    GTK_MODULES: "gail:atk-bridge",
    NO_AT_BRIDGE: "0",
    GDK_SCALE: "1",
    GTK_THEME: "Adwaita",
  };
}

/** The window id from `xdotool search`, then from `wmctrl -l`, or `null`. */
function findWindow() {
  // `--onlyvisible` first: an unmapped helper window matches the name too, and
  // an id that is not a top-level window cannot be maximised.
  for (const args of [["search", "--onlyvisible", "--name", "Myne"], ["search", "--name", "Myne"]]) {
    const xdotool = run("xdotool", args);
    if (!xdotool.ok) continue;
    const id = xdotool.stdout.split("\n").map((l) => l.trim()).filter(Boolean).pop();
    if (id) return { id, source: "xdotool" };
  }
  const wmctrl = run("wmctrl", ["-l"]);
  if (wmctrl.ok) {
    const line = wmctrl.stdout.split("\n").find((l) => l.includes("Myne"));
    if (line) return { id: line.split(/\s+/)[0], source: "wmctrl" };
  }
  return null;
}

/** Poll for the window, then maximise it and print where it landed. */
async function waitForDesktopWindow() {
  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const found = findWindow();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}

function maximiseDesktopWindow(id) {
  // By id first, then by title: an id from `xdotool search` can be a child
  // window, and `wmctrl -i` on one of those fails without saying why.
  const byId = run("wmctrl", ["-i", "-r", id, "-b", "add,maximized_vert,maximized_horz"]);
  if (!byId.ok) run("wmctrl", ["-r", "Myne", "-b", "add,maximized_vert,maximized_horz"]);
  const maximized = run("wmctrl", ["-lG"]);
  const mine = maximized.stdout.split("\n").filter((l) => l.includes("Myne"));
  if (!mine.length) run("xdotool", ["windowsize", id, "100%", "100%"]);
  const geometry = run("xdotool", ["getwindowgeometry", id]);
  return [...geometry.stdout.split("\n"), ...mine]
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" | ");
}

async function launchDesktop({ app, resultsDir, tmpRoot }) {
  const home = join(tmpRoot, "home");
  for (const dir of [home, join(home, ".config"), join(home, ".local", "share"), join(home, ".cache"), join(home, ".local", "state")]) {
    mkdirSync(dir, { recursive: true });
  }
  const appLog = join(resultsDir, "app.log");
  const logFd = openSync(appLog, "a");
  const child = spawn(app, ["--disable-screen-capture-protection"], {
    env: desktopEnv(home),
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  closeSync(logFd);

  const window = await waitForDesktopWindow();
  if (!window) {
    const tailText = tail(appLog) || "(app.log is empty)";
    return {
      errors: [
        `no Myne window after ${LAUNCH_TIMEOUT_MS / 1000}s, so the app did not launch.`,
        `app: ${app}`,
        `app.log tail:\n${tailText}`,
      ],
      app: { child, appLog, home },
    };
  }
  const geometry = maximiseDesktopWindow(window.id);
  return { errors: [], app: { child, appLog, home, window, geometry } };
}

// ---------- android launch ----------

function pause(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** The Android activity/process this app would present, or `null`. */
function findAndroidActivity() {
  const pid = run("adb", ["shell", "pidof", ANDROID_PACKAGE]);
  if (pid.ok && pid.stdout.trim()) return { source: "pidof", detail: pid.stdout.trim() };
  const focus = run("adb", ["shell", "dumpsys", "window"]);
  if (!focus.ok) return null;
  const line = focus.stdout.split("\n").find((l) => l.includes(ANDROID_PACKAGE));
  return line ? { source: "dumpsys window", detail: line.trim() } : null;
}

async function launchAndroid({ app, resultsDir }) {
  const log = join(resultsDir, "app.log");
  const notes = [];
  const record = (label, result) => {
    const body = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
    notes.push(`$ ${label}\n${body}`);
  };

  const device = run("adb", ["wait-for-device"], { timeout: 180_000 });
  record("adb wait-for-device", device);
  if (!device.ok) notes.push("(wait-for-device did not return 0; continuing to the install, which fails first)");

  const install = run("adb", ["install", "-r", app], { timeout: 600_000 });
  record(`adb install -r ${app}`, install);
  if (!install.ok || !/Success/i.test(install.stdout)) {
    writeFileSync(log, notes.join("\n\n") + "\n");
    return { errors: [`adb install failed: ${install.stdout.trim() || install.stderr.trim() || "no output"}`], app: { log } };
  }

  const cleared = run("adb", ["shell", "pm", "clear", ANDROID_PACKAGE], { timeout: 120_000 });
  record(`adb shell pm clear ${ANDROID_PACKAGE}`, cleared);
  if (!cleared.ok) {
    writeFileSync(log, notes.join("\n\n") + "\n");
    return { errors: [`pm clear failed, so the app would start with the previous state: ${cleared.stdout.trim()}`], app: { log } };
  }

  const launched = run("adb", ["shell", "monkey", "-p", ANDROID_PACKAGE, "-c", "android.intent.category.LAUNCHER", "1"], {
    timeout: 120_000,
  });
  record("adb shell monkey -p md.myne.mobile -c android.intent.category.LAUNCHER 1", launched);
  if (!launched.ok) {
    writeFileSync(log, notes.join("\n\n") + "\n");
    return { errors: [`monkey launch failed: ${launched.stdout.trim() || launched.stderr.trim()}`], app: { log } };
  }

  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  let found = null;
  while (Date.now() < deadline) {
    found = findAndroidActivity();
    if (found) break;
    await pause(2000);
  }
  if (!found) {
    const windows = run("adb", ["shell", "dumpsys", "window"], { timeout: 120_000 });
    const dumpTail = windows.stdout.trimEnd().split("\n").slice(-40).join("\n") || "(dumpsys window printed nothing)";
    writeFileSync(log, notes.join("\n\n") + `\n\n$ adb shell dumpsys window (tail)\n${dumpTail}\n`);
    return {
      errors: [
        `no ${ANDROID_PACKAGE} activity after ${LAUNCH_TIMEOUT_MS / 1000}s, so the app did not launch.`,
        `dumpsys window tail:\n${dumpTail}`,
      ],
      app: { log },
    };
  }

  writeFileSync(log, notes.join("\n\n") + `\n\nlaunched: ${found.source}: ${found.detail}\n`);
  return { errors: [], app: { log, activity: found } };
}

// ---------- opencode ----------

/**
 * The opencode argv, in the shape myne-md/.github's classify.mjs uses.
 *
 * `--standalone` runs a private server for this command: several runners share
 * a machine, and a background service would hand one run's session to another.
 * There is deliberately no `--auto`; the permission list is the whole authority.
 */
export function opencodeArgv({ model, prompt }) {
  return ["run", "--standalone", "--log-level", "error", "--format", "json", "--model", model, prompt];
}

/** Every event of an NDJSON stream, skipping lines that are not JSON. */
export function parseEvents(ndjson) {
  const events = [];
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A truncated final line is normal when the child is killed; it is not an event.
    }
  }
  return events;
}

/**
 * Usage and cost out of the event stream, when the model reports them.
 *
 * `step_finish` carries `part.tokens` and `part.cost` in opencode 2.x. A
 * provider that reports neither leaves `available` false rather than a zero,
 * because "$0.00" and "unknown" are different facts in a cost report.
 */
export function summariseEvents(events) {
  const tokens = { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 };
  let cost = 0;
  let costSeen = false;
  const errors = [];
  let steps = 0;
  let toolCalls = 0;
  let texts = 0;

  const addTokens = (t) => {
    if (!t || typeof t !== "object") return;
    for (const [key, into] of [
      ["input", "input"],
      ["output", "output"],
      ["reasoning", "reasoning"],
    ]) {
      if (typeof t[key] === "number") tokens[into] += t[key];
    }
    if (t.cache && typeof t.cache === "object") {
      if (typeof t.cache.read === "number") tokens.cache_read += t.cache.read;
      if (typeof t.cache.write === "number") tokens.cache_write += t.cache.write;
    }
  };

  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "step_finish") {
      steps += 1;
      const part = event.part || {};
      if (typeof part.cost === "number") {
        cost += part.cost;
        costSeen = true;
      }
      addTokens(part.tokens);
      continue;
    }
    if (event.type === "tool_use") {
      toolCalls += 1;
      continue;
    }
    if (event.type === "text") {
      texts += 1;
      continue;
    }
    if (event.type === "error") {
      const e = event.error || {};
      const head = [e.type, e.message, e.status && `status ${e.status}`].filter(Boolean).join(": ");
      const body = e.response && e.response.body ? ` body=${String(e.response.body).slice(0, 400)}` : "";
      errors.push((head || "opencode reported an error") + body);
    }
  }

  const reported = events.some((e) => e && e.type === "step_finish");
  return {
    usage: {
      available: reported && (costSeen || Object.values(tokens).some((v) => v > 0)),
      cost_usd: costSeen ? Number(cost.toFixed(6)) : null,
      tokens,
      unit: "token",
    },
    events: { total: events.length, steps, tool_calls: toolCalls, text_events: texts },
    errors,
  };
}

/** Spawn `opencode run`, enforce the timeout, and keep whatever came back. */
function spawnOpencode({ model, prompt, timeoutMs }) {
  return new Promise((resolvePromise) => {
    const argv = opencodeArgv({ model, prompt });
    const child = spawn("opencode", argv, {
      cwd: ROOT,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      // PWD must follow cwd: the standalone server resolves its project from
      // PWD, and a stale one walks the wrong tree.
      env: {
        ...process.env,
        PWD: ROOT,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions: permissions() }),
      },
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError = null;

    const timer = setTimeout(() => {
      timedOut = true;
      // The group, not just the child: opencode's private server is a second
      // process, and killing only the CLI leaves it holding the results dir.
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ argv, code, signal, stdout, stderr, timedOut, spawnError });
    });
  });
}

/** True when `git status --porcelain` printed anything the walk did not print itself. */
function treeChanges(before) {
  const status = run("git", ["status", "--porcelain"], { cwd: ROOT });
  if (!status.ok) return { error: `git status failed: ${status.stderr.trim()}`, added: [] };
  const lines = status.stdout.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  const known = new Set(before);
  return { error: null, added: lines.filter((l) => !known.has(l)), all: lines };
}

// ---------- main ----------

function usage(message) {
  const body = [
    "usage: node qa/agent/run.mjs --client <desktop-linux|android> --app <path> [--model <provider/model>] [--timeout-min <n>] [--dry-run]",
    message,
  ].filter(Boolean);
  for (const line of body) console.error(line);
  return 2;
}

async function main(argv) {
  const unknown = argv.filter((a) => a.startsWith("--") && !FLAGS.has(a));
  if (unknown.length) return usage(`unknown flag(s): ${unknown.join(", ")}`);

  const client = flagValue(argv, "--client");
  if (!client) return usage();
  if (!PROFILES[client]) {
    return usage(`unknown client ${JSON.stringify(client)}; this lane walks ${Object.keys(PROFILES).join(", ")}.`);
  }
  const app = flagValue(argv, "--app");
  if (!app) return usage("<--app> is required: the AppImage or APK to walk.");
  const model = flagValue(argv, "--model") || DEFAULT_MODEL;
  const timeoutMin = Number(flagValue(argv, "--timeout-min") || DEFAULT_TIMEOUT_MIN);
  if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) return usage("--timeout-min must be a positive number");
  const dryRun = argv.includes("--dry-run");

  const profile = PROFILES[client];
  const resultsDir = resolve(ROOT, profile.results);

  // 1. the plan, through plan.mjs rather than around it
  const read = readScope();
  if (read.errors.length) {
    for (const error of read.errors) console.error(`run: ${error}`);
    return 1;
  }
  const { errors, items } = validateScope({ scope: read.scope, client });
  if (errors.length) {
    for (const error of errors) console.error(`run: ${error}`);
    return 1;
  }
  const assignment = buildAssignment({ client, plan: { items } });

  // 2. results dir and assignment, before anything can fail: a walk that never
  // started still uploads why.
  mkdirSync(join(resultsDir, "items"), { recursive: true });
  writeFileSync(join(resultsDir, "assignment.json"), JSON.stringify(assignment, null, 2) + "\n");
  console.log(`run: ${client} ${items.length} items -> ${profile.results}/assignment.json`);

  const template = readFileSync(join(HERE, "prompt.md"), "utf8");
  const prompt = renderPrompt({ template, client, assignment });
  const timeoutMs = timeoutMin * 60_000;

  if (dryRun) {
    console.log(`run: dry run, nothing launched and no model called`);
    console.log(`run: app would be ${resolve(app)}`);
    if (client === "desktop-linux") {
      console.log(`run: launch ${app} --disable-screen-capture-protection (APPIMAGE_EXTRACT_AND_RUN=1, throwaway HOME)`);
      console.log(`run: window wait: xdotool search --name Myne, fallback wmctrl -l, then maximise`);
    } else {
      console.log(`run: launch adb install -r ${app}; adb shell pm clear ${ANDROID_PACKAGE}; adb shell monkey -p ${ANDROID_PACKAGE} -c android.intent.category.LAUNCHER 1`);
    }
    console.log(`run: opencode ${opencodeArgv({ model, prompt: `<prompt: ${prompt.length} bytes>` }).join(" ")}`);
    console.log(`run: timeout ${timeoutMin} min; results under ${profile.results}/`);
    return 0;
  }

  const dirtyBefore = treeChanges([]).all || [];
  if (!existsSync(app)) {
    console.error(`run: ${app} does not exist. The build job uploads it as an artifact; download it first.`);
    return 1;
  }

  const tmpRoot = join(process.env.RUNNER_TEMP || tmpdir(), `qa-agent-${client}`);
  mkdirSync(tmpRoot, { recursive: true });

  // 3. the app, up and visible before the agent says anything
  const launch = client === "desktop-linux"
    ? await launchDesktop({ app, resultsDir, tmpRoot })
    : await launchAndroid({ app, resultsDir });

  if (launch.errors.length) {
    for (const error of launch.errors) console.error(`run: ${error}`);
    if (launch.app.child && launch.app.child.pid) {
      try {
        process.kill(-launch.app.child.pid, "SIGKILL");
      } catch {
        launch.app.child.kill("SIGKILL");
      }
    }
    return 1;
  }
  if (client === "desktop-linux") {
    console.log(`run: app ${resolve(app)}`);
    console.log(`run: window ${launch.app.window.id} via ${launch.app.window.source}, maximised`);
    console.log(`run: geometry ${launch.app.geometry}`);
  } else {
    console.log(`run: activity via ${launch.app.activity.source}: ${launch.app.activity.detail}`);
  }

  // 4. the walk
  const startedAt = Date.now();
  const result = await spawnOpencode({ model, prompt, timeoutMs });

  // 5. everything the run produced, whatever its outcome
  writeFileSync(join(resultsDir, "agent-output.ndjson"), result.stdout);
  if (result.stderr.trim()) writeFileSync(join(resultsDir, "opencode-stderr.log"), result.stderr);

  const events = parseEvents(result.stdout);
  const summary = summariseEvents(events);
  const written = (() => {
    try {
      return readdirSync(join(resultsDir, "items")).filter((f) => f.endsWith(".json")).length;
    } catch {
      return 0;
    }
  })();

  writeFileSync(
    join(resultsDir, "agent-output.json"),
    JSON.stringify(
      {
        client,
        model,
        command: result.argv.slice(0, -1).concat("[prompt]"),
        exit_code: result.code,
        signal: result.signal,
        timed_out: result.timedOut,
        duration_ms: Date.now() - startedAt,
        events: summary.events,
        usage: summary.usage,
        errors: summary.errors,
        item_results: written,
      },
      null,
      2,
    ) + "\n",
  );

  let failed = false;
  if (result.spawnError) {
    console.error(`run: could not start opencode: ${result.spawnError.message}`);
    failed = true;
  } else if (result.timedOut) {
    console.error(`run: opencode hit the ${timeoutMin} min timeout and was killed; partial results kept.`);
    failed = true;
  } else if (result.code !== 0) {
    const reason = summary.errors.length ? summary.errors.join(" | ") : `${result.stderr.length} bytes of stderr, no error event`;
    console.error(`run: opencode exit ${result.code}: ${reason}`);
    if (result.stderr.trim()) console.error(`run: stderr tail:\n${tail(join(resultsDir, "opencode-stderr.log"), 20)}`);
    failed = true;
  }

  // 6. the tree is the input, not the output
  const changes = treeChanges(dirtyBefore);
  if (changes.error) {
    console.error(`run: ${changes.error}`);
    failed = true;
  } else if (changes.added.length) {
    console.error("run: the agent changed the working tree, which the walk may not do:");
    for (const line of changes.added) console.error(`run:   ${line}`);
    failed = true;
  } else if (changes.all.length) {
    console.log("run: the tree was already dirty before the walk and the agent added nothing.");
  }

  console.log(
    `run: ${written} item result(s), ${summary.events.tool_calls} tool call(s), ` +
      `${summary.events.steps} step(s)` +
      (summary.usage.available ? `, cost $${summary.usage.cost_usd ?? "?"}` : ", no usage reported"),
  );
  console.log(`run: report with node qa/agent/report.mjs --results-dir qa/results --out qa-summary`);

  // The desktop app outlives the walk unless it is killed here, and a stray
  // WebKit process on the runner makes the next job's window search ambiguous.
  if (launch.app.child && launch.app.child.pid) {
    try {
      process.kill(-launch.app.child.pid, "SIGTERM");
    } catch {
      launch.app.child.kill("SIGTERM");
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

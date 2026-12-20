#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MOBILE_TAURI_DIR = join(ROOT, "mobile", "src-tauri");
const UNSET_HOST_ENV = [
  "CC",
  "CXX",
  "CFLAGS",
  "CXXFLAGS",
  "LDFLAGS",
  "CPATH",
  "C_INCLUDE_PATH",
  "LIBRARY_PATH",
  "PKG_CONFIG_PATH",
];

const log = (message) => process.stdout.write(`${message}\n`);
const warn = (message) => process.stderr.write(`${message}\n`);

function fail(message, status = 1) {
  warn(`!! ${message}`);
  process.exit(status);
}

function commandOnPath(command) {
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(entry || ".", command);
    try {
      accessSync(candidate, constants.X_OK);
      return resolve(candidate);
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

function resolveX86sim() {
  const override = process.env.MYNE_DEV_X86SIM;
  if (override) {
    if (override.endsWith(".AppImage")) {
      return {
        command: commandOnPath("appimage-run") ?? "appimage-run",
        args: [override],
      };
    }
    const onPath = !isAbsolute(override) && !override.includes(sep)
      ? commandOnPath(override)
      : null;
    return { command: onPath ?? override, args: [] };
  }

  const onPath = commandOnPath("x86sim");
  if (onPath) return { command: onPath, args: [] };

  const appImage = join(homedir(), "Applications", "x86sim", "x86sim.AppImage");
  const appImageRun = commandOnPath("appimage-run");
  if (existsSync(appImage) && appImageRun) {
    return { command: appImageRun, args: [appImage] };
  }

  fail(
    "x86sim is not installed or could not be found. Install it and run `x86sim dev setup …`, " +
      "or set MYNE_DEV_X86SIM to its executable or AppImage.",
  );
}

function x86simArgs(invocation, args) {
  return [...invocation.args, ...args];
}

function requiredExport(output, name) {
  const match = new RegExp(`^export ${name}='([^']*)'\\r?$`, "m").exec(output);
  if (!match) fail(`x86sim dev env did not export ${name}.`);
  return match[1];
}

function objectFilesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return objectFilesUnder(path);
    return entry.isFile() && entry.name.endsWith(".o") ? [path] : [];
  });
}

const x86sim = resolveX86sim();
const env = { ...process.env };
for (const name of UNSET_HOST_ENV) delete env[name];
if (env.TMPDIR === undefined) env.TMPDIR = "/tmp";

const envResult = spawnSync(x86sim.command, x86simArgs(x86sim, ["dev", "env"]), {
  cwd: ROOT,
  env,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
if (envResult.error || envResult.status !== 0) {
  if (envResult.stderr) process.stderr.write(envResult.stderr);
  if (envResult.error) warn(`!! could not run x86sim dev env: ${envResult.error.message}`);
  process.exit(1);
}

env.PATH = requiredExport(envResult.stdout, "PATH");
const x86simLibraryPath = requiredExport(envResult.stdout, "LD_LIBRARY_PATH");
env.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH
  ? `${x86simLibraryPath}:${process.env.LD_LIBRARY_PATH}`
  : x86simLibraryPath;

function runChecked(command, args, { cwd = ROOT, preserveExitStatus = false } = {}) {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.error) fail(`could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) process.exit(preserveExitStatus ? (result.status ?? 1) : 1);
}

log("==> building the embedded mobile frontend");
runChecked("pnpm", ["--filter", "myne-mobile", "build"]);

log("==> locating Tauri and plugin Swift sources with cargo metadata");
const metadataResult = spawnSync(
  "cargo",
  ["metadata", "--format-version", "1", "--manifest-path", "mobile/src-tauri/Cargo.toml"],
  {
    cwd: ROOT,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  },
);
if (metadataResult.error) fail(`could not run cargo metadata: ${metadataResult.error.message}`);
if (metadataResult.status !== 0) process.exit(1);

let metadata;
try {
  metadata = JSON.parse(metadataResult.stdout);
} catch (error) {
  fail(`could not parse cargo metadata: ${error.message}`);
}

const tauriPackage = metadata.packages.find((pkg) => pkg.name === "tauri");
if (!tauriPackage) fail("cargo metadata did not contain the tauri package.");
const tauriDir = dirname(tauriPackage.manifest_path);
const tauriDirName = basename(tauriDir);
const targetDir = resolve(ROOT, process.env.CARGO_TARGET_DIR ?? "mobile/src-tauri/target");
const tauriApi = join(targetDir, "tauri-ios-api", tauriDirName, "src");
if (!existsSync(tauriApi)) {
  mkdirSync(dirname(tauriApi), { recursive: true });
  cpSync(join(tauriDir, "mobile", "ios-api"), tauriApi, {
    recursive: true,
    dereference: true,
  });
}

const mobilePackage = metadata.packages.find((pkg) => pkg.name === "myne-mobile");
if (!mobilePackage) fail("cargo metadata did not contain the myne-mobile package.");
const resolveNodes = new Map((metadata.resolve?.nodes ?? []).map((node) => [node.id, node]));
const reachable = new Set();
const pending = [mobilePackage.id];
while (pending.length > 0) {
  const id = pending.pop();
  if (reachable.has(id)) continue;
  reachable.add(id);
  const node = resolveNodes.get(id);
  for (const dependency of node?.dependencies ?? []) {
    pending.push(typeof dependency === "string" ? dependency : dependency.pkg);
  }
}
const plugins = metadata.packages.filter((pkg) =>
  reachable.has(pkg.id) && existsSync(join(dirname(pkg.manifest_path), "ios", "Package.swift")),
);
log(`==> building plugin Swift objects (${plugins.length} packages)`);
const tauriBuildDir = join(
  targetDir,
  "tauri-ios-api",
  tauriDirName,
  "build",
  "arm64-apple-ios-simulator",
  "debug",
  "Tauri.build",
);
mkdirSync(tauriBuildDir, { recursive: true });
for (const entry of readdirSync(tauriBuildDir, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith(".o")) {
    rmSync(join(tauriBuildDir, entry.name), { force: true });
  }
}

for (const plugin of plugins) {
  const pluginDir = dirname(plugin.manifest_path);
  const base = join(ROOT, ".opencode", "dev-ios", "swift", `${plugin.name}-${plugin.version}`);
  const pluginIosDir = join(base, "ios");
  log(`    ${plugin.name} ${plugin.version}`);
  rmSync(pluginIosDir, { recursive: true, force: true });
  cpSync(join(pluginDir, "ios"), pluginIosDir, { recursive: true, dereference: true });

  const tauriLinkDir = join(base, ".tauri");
  const tauriLink = join(tauriLinkDir, "tauri-api");
  mkdirSync(tauriLinkDir, { recursive: true });
  rmSync(tauriLink, { recursive: true, force: true });
  symlinkSync(tauriApi, tauriLink, "dir");

  runChecked("swift", [
    "build",
    "--build-system",
    "native",
    "--swift-sdk",
    "darwin",
    "--triple",
    "arm64-apple-ios-simulator",
    "-c",
    "debug",
    "--target",
    plugin.name,
    "--scratch-path",
    join(base, "build"),
    "-j",
    "2",
  ], { cwd: pluginIosDir });

  const moduleBuildDir = join(
    base,
    "build",
    "arm64-apple-ios-simulator",
    "debug",
    `${plugin.name.replaceAll("-", "_")}.build`,
  );
  for (const objectFile of objectFilesUnder(moduleBuildDir)) {
    copyFileSync(objectFile, join(tauriBuildDir, basename(objectFile)));
  }
}

log("==> building the iOS app with x86sim");
runChecked(x86sim.command, x86simArgs(x86sim, ["dev", "build", MOBILE_TAURI_DIR]), {
  preserveExitStatus: true,
});

log("==> launching the iOS app in the x86sim simulator");
const runArgs = ["dev", "run", MOBILE_TAURI_DIR, "--no-build", "--start"];
if (process.env.MYNE_DEV_IOS_DEVICE) {
  runArgs.push("--phone", process.env.MYNE_DEV_IOS_DEVICE);
}
runChecked(x86sim.command, x86simArgs(x86sim, runArgs), { preserveExitStatus: true });

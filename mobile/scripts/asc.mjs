#!/usr/bin/env node
// App Store Connect helpers for the signed iOS lane (`.github/workflows/
// ios-testflight.yml`).
//
//   profiles --dir <dir> [--certificate <serial>]
//       download the App Store profile of every Myne iOS bundle id, so a clean
//       runner can sign the app and its three embedded targets; with
//       `--certificate`, only profiles that carry that certificate
//   create-profiles --certificate <serial>
//       create the missing IOS_APP_STORE profiles for that certificate
//   build-status --build <CFBundleVersion> [--app <id>] [--timeout <s>]
//       wait for Apple to finish processing an upload
//
// Auth is an App Store Connect API key (Admin role) from ASC_KEY_ID,
// ASC_ISSUER_ID and ASC_KEY_PATH (default: Apple's
// `~/.appstoreconnect/private_keys/AuthKey_<id>.p8`). Zero dependencies.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const APP_ID = "6818132107"; // Myne: open-source, E2EE notes

// The four bundle ids `mobile/src-tauri/ios/project.yml` embeds.
const BUNDLES = [
  { identifier: "md.myne.mobile", bundleId: "NG3YUT666W", label: "App" },
  { identifier: "md.myne.mobile.widgets", bundleId: "GCAY2Y5H44", label: "Widgets" },
  { identifier: "md.myne.mobile.watchkitapp", bundleId: "6GUWPWRGUQ", label: "Watch" },
  { identifier: "md.myne.mobile.watchkitapp.ext", bundleId: "6T4P9M5ZS8", label: "Watch complication" },
];

const keyId = process.env.ASC_KEY_ID;
const issuerId = process.env.ASC_ISSUER_ID;
const keyPath =
  process.env.ASC_KEY_PATH ??
  path.join(os.homedir(), ".appstoreconnect", "private_keys", `AuthKey_${keyId}.p8`);

function token() {
  if (!keyId || !issuerId) {
    throw new Error("ASC_KEY_ID and ASC_ISSUER_ID must be set");
  }
  const key = fs.readFileSync(keyPath, "utf8");
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({
    iss: issuerId,
    iat: now,
    exp: now + 600,
    aud: "appstoreconnect-v1",
  })}`;
  // The JWT wants the raw R||S pair; a DER signature is rejected.
  const signature = crypto
    .createSign("SHA256")
    .update(unsigned)
    .sign({ key, dsaEncoding: "ieee-p1363" })
    .toString("base64url");
  return `${unsigned}.${signature}`;
}

async function api(pathname, init = {}) {
  const response = await fetch(`https://api.appstoreconnect.apple.com${pathname}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token()}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = body?.errors?.map((error) => `${error.title}: ${error.detail}`).join("; ") ?? "";
    throw new Error(`${init.method ?? "GET"} ${pathname} -> ${response.status} ${detail}`);
  }
  return body;
}

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

async function certificateBySerial(serial) {
  const list = await api(
    "/v1/certificates?limit=200&fields[certificates]=name,certificateType,serialNumber,expirationDate",
  );
  const certificate = (list.data ?? []).find(
    (candidate) => candidate.attributes.serialNumber?.toLowerCase() === serial.toLowerCase(),
  );
  if (!certificate) {
    throw new Error(`no App Store Connect certificate carries serial ${serial}`);
  }
  return certificate;
}

// The profiles Xcode manages are NOT in the account-wide /v1/profiles list; the
// bundle id's own relationship returns them. A profile's certificate list is a
// second relationship, so a rotated certificate selects exactly its profiles.
async function appStoreProfiles(bundleId) {
  const list = await api(
    `/v1/bundleIds/${bundleId}/profiles?limit=50` +
      `&fields[profiles]=name,profileType,profileState,expirationDate,profileContent`,
  );
  return (list.data ?? []).filter(
    (profile) => profile.attributes.profileType === "IOS_APP_STORE" && profile.attributes.profileState === "ACTIVE",
  );
}

async function profileCarries(profileId, serial) {
  let list;
  try {
    list = await api(
      `/v1/profiles/${profileId}/certificates?limit=50&fields[certificates]=serialNumber`,
    );
  } catch (error) {
    // An Xcode-managed profile is visible only through its bundle id; its id is
    // not addressable, so it cannot be attributed to a certificate.
    if (String(error.message).includes("-> 404")) return false;
    throw error;
  }
  return (list.data ?? []).some(
    (certificate) => certificate.attributes.serialNumber?.toLowerCase() === serial.toLowerCase(),
  );
}

async function chooseProfile(bundle, serial) {
  const candidates = await appStoreProfiles(bundle.bundleId);
  const matching = serial
    ? (await Promise.all(
        candidates.map(async (candidate) => ((await profileCarries(candidate.id, serial)) ? candidate : null)),
      )).filter(Boolean)
    : candidates;
  if (matching.length === 0) return null;
  if (!serial) {
    // Legacy call: prefer the Xcode-managed profile, the one the manual release
    // builds signed with.
    return matching.find((profile) => profile.attributes.name.startsWith("iOS Team Store")) ?? matching[0];
  }
  // Several profiles can carry one certificate; the newest expiration is the
  // one created for it.
  return matching.sort((a, b) =>
    String(b.attributes.expirationDate).localeCompare(String(a.attributes.expirationDate)),
  )[0];
}

async function profiles() {
  const dir = arg("dir", "profiles");
  const serial = arg("certificate");
  fs.mkdirSync(dir, { recursive: true });
  let missing = 0;
  for (const bundle of BUNDLES) {
    const profile = await chooseProfile(bundle, serial);
    if (!profile) {
      console.error(
        `missing: no ACTIVE IOS_APP_STORE profile for ${bundle.identifier}` +
          (serial ? ` carrying certificate ${serial} (run create-profiles)` : ""),
      );
      missing += 1;
      continue;
    }
    const file = path.join(dir, `${bundle.identifier}.mobileprovision`);
    fs.writeFileSync(file, Buffer.from(profile.attributes.profileContent, "base64"));
    console.log(`${bundle.identifier} <- ${profile.attributes.name} (expires ${profile.attributes.expirationDate})`);
  }
  if (missing > 0) process.exit(1);
}

async function createProfiles() {
  const serial = arg("certificate");
  if (!serial) throw new Error("--certificate <serial> is required");
  const certificate = await certificateBySerial(serial);
  for (const bundle of BUNDLES) {
    const existing = await chooseProfile(bundle, serial);
    if (existing) {
      console.log(`exists: ${bundle.identifier} <- ${existing.attributes.name}`);
      continue;
    }
    const created = await api("/v1/profiles", {
      method: "POST",
      body: JSON.stringify({
        data: {
          type: "profiles",
          attributes: {
            // Unique per certificate, so a rotation does not collide on the name.
            name: `Myne ${bundle.label} App Store ${certificate.id}`,
            profileType: "IOS_APP_STORE",
          },
          relationships: {
            bundleId: { data: { type: "bundleIds", id: bundle.bundleId } },
            certificates: { data: [{ type: "certificates", id: certificate.id }] },
          },
        },
      }),
    });
    console.log(`created: ${bundle.identifier} <- ${created.data.attributes.name}`);
  }
}

async function buildStatus() {
  const app = arg("app", APP_ID);
  const version = arg("build");
  const timeoutS = Number(arg("timeout", "1800"));
  if (!version) throw new Error("--build <CFBundleVersion> is required");
  const deadline = Date.now() + timeoutS * 1000;
  for (;;) {
    const list = await api(
      `/v1/builds?filter[app]=${app}&filter[version]=${encodeURIComponent(version)}` +
        `&limit=1&sort=-uploadedDate&fields[builds]=version,processingState,uploadedDate`,
    );
    const build = list.data?.[0];
    if (build) {
      const { processingState, uploadedDate } = build.attributes;
      console.log(`${version}: ${processingState} (uploaded ${uploadedDate})`);
      if (processingState === "VALID") return;
      if (processingState === "INVALID" || processingState === "FAILED") {
        throw new Error(`App Store Connect rejected ${version}: ${processingState}`);
      }
    } else {
      console.log(`${version}: not listed yet`);
    }
    if (Date.now() > deadline) {
      throw new Error(`${version}: still not VALID after ${timeoutS}s`);
    }
    await new Promise((resolve) => setTimeout(resolve, 30000));
  }
}

const command = process.argv[2];
if (command === "profiles") await profiles();
else if (command === "create-profiles") await createProfiles();
else if (command === "build-status") await buildStatus();
else {
  console.error(
    "usage: asc.mjs profiles --dir <dir> [--certificate <serial>] | " +
      "create-profiles --certificate <serial> | " +
      "build-status --build <version> [--app <id>] [--timeout <s>]",
  );
  process.exit(2);
}

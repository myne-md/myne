{ lib
, stdenv
, fetchPnpmDeps
, pnpmConfigHook
, pnpm_11
, nodejs
, rustPlatform
, rustToolchain
, pkg-config
, makeWrapper
, python3
, git
, gtk3
, gsettings-desktop-schemas
, webkitgtk_4_1
, libsoup_3
, alsa-lib
, libayatana-appindicator
, librsvg
, glib-networking
, openssl
, sqlite
, oniguruma
, src
, version
# The commit this derivation was built from, and the daily-nightly stamp that
# names it. Both come from the flake's own metadata (flake.nix); a tree Nix
# cannot attribute to a commit passes `rev = "unknown"` and `stamp = null`,
# which keeps the previous `-unstable-dirty` behaviour.
, rev ? "unknown"
, stamp ? null
}:

let
  pname = "myne";

  # The workspace lockfile sits at the repository root; package.nix lives in
  # packaging/nix/.
  cargoDeps = rustPlatform.importCargoLock {
    lockFile = ../../Cargo.lock;
  };

  pnpmDeps = fetchPnpmDeps {
    inherit pname version src;
    pnpm = pnpm_11;
    fetcherVersion = 4;
    hash = "sha256-JKs1mVhA3rh+FnDc2hnftIgYLf9UyOUEq0W9icSDVNw=";
  };
in
stdenv.mkDerivation {
  inherit pname version src;

  inherit cargoDeps pnpmDeps;

  nativeBuildInputs = [
    rustToolchain
    rustPlatform.cargoSetupHook
    pkg-config
    nodejs
    pnpm_11
    pnpmConfigHook
    makeWrapper
    python3
    git
  ];

  # The same native stack the AppImage and the Arch package link against.
  buildInputs = [
    gtk3
    webkitgtk_4_1
    libsoup_3
    alsa-lib
    libayatana-appindicator
    librsvg
    glib-networking
    openssl
    sqlite
    oniguruma
  ];

  # pnpmConfigHook installs node_modules from the fetched store. Cargo uses the
  # vendored registry from cargoSetupHook; neither phase may reach the network.
  CARGO_NET_OFFLINE = "true";
  pnpm_config_manage_package_manager_versions = "false";

  # `__BUILD_COMMIT__` (vite.config.ts) reads this before falling back to
  # `git rev-parse --short=9 HEAD`. That fallback cannot work here: the flake
  # source carries no `.git`, so the About panel printed "unknown" for a build
  # whose commit the store path already named.
  MYNE_BUILD_COMMIT = rev;

  buildPhase = ''
    runHook preBuild

    # Absolute: the Tauri CLI runs cargo from src-tauri/, so a relative
    # CARGO_TARGET_DIR would split the build into two target dirs (the sidecars
    # in <root>/target, the app in <root>/src-tauri/target).
    export CARGO_TARGET_DIR="$PWD/target"

    ${lib.optionalString (stamp != null) ''
      # The version the About title and `app_started` print is the commit's,
      # not the release number: stamp the three files the release and nightly
      # lanes stamp. Re-derive the string with scripts/nightly-version.mjs
      # first, so a drift between this expression's format and the script's
      # fails the build instead of shipping a version nothing else agrees
      # with.
      derived="$(node scripts/nightly-version.mjs --at ${stamp.at} --sha ${stamp.sha})"
      if [ "$derived" != "${version}" ]; then
        echo "package.nix: version ${version} disagrees with scripts/nightly-version.mjs ($derived)" >&2
        exit 1
      fi
      node scripts/nightly-version.mjs --stamp "${version}"
    ''}

    # `tauri build` runs beforeBuildCommand:
    #   pnpm sidecar:release && pnpm build
    # The first builds and stages the four externalBin sidecars, the second
    # produces the Vite dist that tauri-build embeds. --no-bundle leaves the
    # install layout to installPhase (the AppImage/Arch recipes do the same).
    pnpm tauri build --no-bundle

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    mkdir -p $out/bin $out/lib/Myne

    # The executables live in $out/bin and the resources in $out/lib/Myne: Tauri
    # resolves resource_dir as exe_dir/../lib/<productName> on Linux, which is
    # exactly the usr/bin + usr/lib/Myne layout the .deb and the Flatpak
    # manifest ship. Keeping the binaries one level deeper would point
    # resource_dir at $out/lib/lib/Myne and strand the dictionaries and models.
    for bin in myne-desktop myne myne-mcp myne-tor myne-clipper-host; do
      install -Dm755 "target/release/$bin" "$out/bin/$bin"
    done

    # bundle.resources in tauri.conf.json maps these to <resource>/dictionaries
    # and <resource>/models.
    cp -r src-tauri/resources/dictionaries $out/lib/Myne/
    cp -r src-tauri/resources/models $out/lib/Myne/

    # The prebuilt bundle skips wrapGAppsHook, so GTK's folder picker aborts
    # with "No GSettings schemas are installed on the system" without these two
    # schema directories. Keep the wrapper minimal; the rest of the session
    # environment is inherited.
    wrapProgram $out/bin/myne-desktop \
      --prefix XDG_DATA_DIRS : "${gtk3}/share/gsettings-schemas/${gtk3.name}" \
      --prefix XDG_DATA_DIRS : "${gsettings-desktop-schemas}/share/gsettings-schemas/${gsettings-desktop-schemas.name}"

    # `myne` is the CLI thin client; the GUI is myne-desktop (same split as the
    # Arch package and every other bundle).

    install -Dm644 packaging/arch/myne.desktop \
      $out/share/applications/md.myne.desktop.desktop

    install -Dm644 src-tauri/icons/32x32.png \
      $out/share/icons/hicolor/32x32/apps/md.myne.desktop.png
    install -Dm644 src-tauri/icons/64x64.png \
      $out/share/icons/hicolor/64x64/apps/md.myne.desktop.png
    install -Dm644 src-tauri/icons/128x128.png \
      $out/share/icons/hicolor/128x128/apps/md.myne.desktop.png
    install -Dm644 src-tauri/icons/128x128@2x.png \
      $out/share/icons/hicolor/256x256/apps/md.myne.desktop.png
    install -Dm644 src-tauri/icons/icon.png \
      $out/share/icons/hicolor/512x512/apps/md.myne.desktop.png

    runHook postInstall
  '';

  meta = {
    description = "End-to-end-encrypted, local-first markdown notes desktop client";
    homepage = "https://myne.md";
    license = lib.licenses.agpl3Only;
    platforms = [ "x86_64-linux" "aarch64-linux" ];
    mainProgram = "myne-desktop";
  };
}

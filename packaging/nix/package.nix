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
, src
, version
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
  ];

  # pnpmConfigHook installs node_modules from the fetched store. Cargo uses the
  # vendored registry from cargoSetupHook; neither phase may reach the network.
  CARGO_NET_OFFLINE = "true";
  pnpm_config_manage_package_manager_versions = "false";

  buildPhase = ''
    runHook preBuild

    # Absolute: the Tauri CLI runs cargo from src-tauri/, so a relative
    # CARGO_TARGET_DIR would split the build into two target dirs (the sidecars
    # in <root>/target, the app in <root>/src-tauri/target).
    export CARGO_TARGET_DIR="$PWD/target"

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

    mkdir -p $out/lib/myne $out/bin

    for bin in myne-desktop myne myne-mcp myne-tor myne-clipper-host; do
      install -Dm755 "target/release/$bin" "$out/lib/myne/$bin"
    done

    # bundle.resources in tauri.conf.json maps these to <resource>/dictionaries
    # and <resource>/models. The AppImage puts them in usr/lib/Myne next to the
    # binary's parent; the flat bundle and this package keep the sibling layout.
    cp -r src-tauri/resources/dictionaries $out/lib/myne/
    cp -r src-tauri/resources/models $out/lib/myne/

    # Tauri's resource_dir on Linux resolves ../lib/Myne from the executable.
    # The executable lives in $out/lib/myne, so expose the same directory under
    # that name as well.
    ln -s $out/lib/myne $out/lib/Myne

    # The prebuilt bundle skips wrapGAppsHook, so GTK's folder picker aborts
    # with "No GSettings schemas are installed on the system" without these two
    # schema directories. Keep the wrapper minimal; the rest of the session
    # environment is inherited.
    makeWrapper $out/lib/myne/myne-desktop $out/bin/myne-desktop \
      --prefix XDG_DATA_DIRS : "${gtk3}/share/gsettings-schemas/${gtk3.name}" \
      --prefix XDG_DATA_DIRS : "${gsettings-desktop-schemas}/share/gsettings-schemas/${gsettings-desktop-schemas.name}"

    # `myne` is the CLI thin client; the GUI is myne-desktop (same split as the
    # Arch package and every other bundle).
    ln -s $out/lib/myne/myne $out/bin/myne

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

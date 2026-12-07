# Nix package (source build)

`flake.nix` exposes the desktop client as `packages.<system>.default` and
`packages.<system>.myne`. The derivation builds the application from the flake
source; it does not download a bundle or an AppImage.

## Use from another flake

    inputs.myne.url = "github:myne-md/myne/develop";

    # in a NixOS/home-manager module
    environment.systemPackages = [
      inputs.myne.packages.${pkgs.stdenv.hostPlatform.system}.default
    ];

`nix flake update myne` moves the input to the latest commit on `develop` and
the next rebuild compiles that commit. This is the nightly-tracking path: the
commit is the pin, so there is no AppImage hash to refresh.

The package builds in release mode with the workspace `Cargo.lock` and
`pnpm-lock.yaml`; `pnpmDeps` and `cargoDeps` are fixed-output derivations, so
the build itself is offline.

The derivation uses the repository's `rust-toolchain.toml` (1.96.0) through
`rust-overlay`. nixpkgs' default rustc 1.98.1 miscompiles the AVX-512 intrinsics
in `rten-gemm` and `candle-core` with an LLVM signature mismatch; do not switch
the package to the default `rustPlatform` without re-testing that path.

## In this repository

    nix build .#default
    ./result/bin/myne-desktop

    nix develop          # the existing development shell, unchanged

## Notes

- The version is the commit's identity, not the release number: the package
  stamps the nightly calendar version `scripts/nightly-version.mjs` defines
  (`YYYY.M.D-nightly.tHHMM.g<sha7>`), computed from the commit's own UTC
  timestamp so the same commit always produces the same store path. The
  release number stays in the tree for the release lane.
- The About panel's Build row prints the commit, read from
  `MYNE_BUILD_COMMIT` at Vite build time. The source carries no `.git`, so the
  panel's `git rev-parse` fallback cannot answer and used to read "unknown".
- The in-app updater cannot replace a Nix store path. Updates come from
  `nix flake update myne` + a rebuild, so the update channel row keeps reading
  the stable feed; a Nix build never self-updates.
- The package installs the four sidecars (`myne`, `myne-mcp`, `myne-tor`,
  `myne-clipper-host`) beside `myne-desktop` in `$out/bin`, and the
  dictionaries and model manifests in `$out/lib/Myne` — the same
  `usr/bin` + `usr/lib/Myne` split the .deb and the Flatpak manifest ship,
  which is where Tauri's `resource_dir` looks for a binary in `bin`.

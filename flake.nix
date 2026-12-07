{
  # Source-built desktop client plus the development shell. The old flake
  # wrapped a published AppImage and therefore contradicted the source-only
  # release policy; this flake builds from the checkout and exposes no prebuilt
  # binary. `nix build .#default` compiles the application and its sidecars.
  description = "Myne — source-built desktop client and development shell";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  inputs.rust-overlay.url = "github:oxalica/rust-overlay";
  inputs.rust-overlay.inputs.nixpkgs.follows = "nixpkgs";

  outputs = { self, nixpkgs, rust-overlay }:
    let
      inherit (nixpkgs) lib;

      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll = lib.genAttrs systems;

      # What this checkout IS, for the package name and for the About panel.
      #
      # The commit is the pin, so it is also the identity: the version is the
      # one `scripts/nightly-version.mjs` defines for every nightly surface,
      # computed from the commit's own UTC timestamp rather than from a wall
      # clock so the same commit always produces the same store path.
      # `package.nix` re-runs that script against these two values and fails
      # the build when the formats disagree, which is what keeps this
      # expression honest.
      #
      # `lastModifiedDate` is `YYYYMMDDHHMMSS` in UTC; `shortRev` is absent for
      # a tarball or a tree Nix cannot attribute to a commit, and both are
      # guarded so such a build keeps the `-unstable-dirty` name instead of
      # claiming a commit it cannot name.
      identity =
        let
          at = self.lastModifiedDate or null;
          shortRev = self.shortRev or null;
        in
        if at == null || shortRev == null then
          null
        else
          let
            year = lib.substring 0 4 at;
            month = toString (lib.toIntBase10 (lib.substring 4 2 at));
            day = toString (lib.toIntBase10 (lib.substring 6 2 at));
            time = lib.substring 8 4 at;
          in
          {
            at = "${year}-${lib.substring 4 2 at}-${lib.substring 6 2 at}T${lib.substring 8 2 at}:${lib.substring 10 2 at}:00Z";
            sha = shortRev;
            rev = self.dirtyRev or self.rev or shortRev;
            version = "${year}.${month}.${day}-nightly.t${time}.g${lib.substring 0 7 shortRev}";
          };
    in {
      packages = forAll (system:
        let
          pkgs = import nixpkgs {
            inherit system;
            overlays = [ rust-overlay.overlays.default ];
          };
          # Build with the repository's pinned toolchain, not nixpkgs' default:
          # rustc 1.98.1 miscompiles the AVX-512 intrinsics in rten-gemm and
          # candle-core (LLVM signature mismatch), while rust-toolchain.toml
          # pins 1.96.0.
          rustToolchain = pkgs.rust-bin.fromRustupToolchainFile ./rust-toolchain.toml;
          rustPlatform = pkgs.makeRustPlatform {
            cargo = rustToolchain;
            rustc = rustToolchain;
          };
          version =
            if identity == null then
              (lib.importJSON ./package.json).version + "-unstable-dirty"
            else
              identity.version;
          myne = pkgs.callPackage ./packaging/nix/package.nix {
            inherit version rustPlatform rustToolchain;
            src = self;
            rev = if identity == null then (self.dirtyRev or "unknown") else identity.rev;
            stamp = if identity == null then null else { inherit (identity) at sha; };
          };
        in {
          default = myne;
          myne = myne;
        });

      nixosModules.default = { pkgs, ... }: {
        environment.systemPackages = [
          self.packages.${pkgs.stdenv.hostPlatform.system}.default
        ];
      };

      devShells = forAll (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in {
          default = pkgs.mkShell {
            packages = with pkgs; [
              nodejs
              pnpm
              rustc
              cargo
              pkg-config
              openssl
            ];
          };
        });
    };
}

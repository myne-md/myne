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
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll = nixpkgs.lib.genAttrs systems;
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
          version = (nixpkgs.lib.importJSON ./package.json).version
            + "-unstable-" + (self.shortRev or "dirty");
          myne = pkgs.callPackage ./packaging/nix/package.nix {
            inherit version rustPlatform rustToolchain;
            src = self;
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

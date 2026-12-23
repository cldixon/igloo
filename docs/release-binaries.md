# Releasing the `igloo` binaries

How the command-line tool is built, signed and published (IGL-36). This describes the workflow; it
has not been added to `.github/` yet, and nothing here has run in GitHub Actions.

## What is released

One archive per platform. Each holds `igloo`, `igloo-mcp` (which `igloo mcp` looks for next to
itself), the README and the licence, once there is one.

| Target                       | Runner             | Built with                               | Archive                              |
| ---------------------------- | ------------------ | ---------------------------------------- | ------------------------------------ |
| `aarch64-apple-darwin`       | `macos-latest`     | `cargo build`                            | `igloo-<version>-macos-arm64.tar.gz` |
| `x86_64-apple-darwin`        | `macos-latest`     | `cargo build --target`, cross from arm64 | `igloo-<version>-macos-x64.tar.gz`   |
| `x86_64-unknown-linux-musl`  | `ubuntu-latest`    | `cargo build --target` with `musl-tools` | `igloo-<version>-linux-x64.tar.gz`   |
| `aarch64-unknown-linux-musl` | `ubuntu-24.04-arm` | `cargo build --target` with `musl-tools` | `igloo-<version>-linux-arm64.tar.gz` |

The Linux binaries are static, so they run on any distribution. TLS is rustls (with `aws-lc-rs`,
which needs a C compiler, hence `musl-tools`), so there is no OpenSSL to find. On Linux the keychain
is reached over D-Bus without linking `libdbus`; where there is none, sign-ins go to a file with
permission 0600.

The macOS binaries are not notarised. Installed with `curl` or Homebrew they run as they are;
downloaded with a browser, macOS refuses them until the user allows it. Notarising needs an Apple
developer account.

## Steps

The workflow starts on a tag `v*`. The version in `Cargo.toml` must match the tag; the first job
checks that and stops otherwise.

1. **Test.** `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`.
2. **Build**, as a matrix over the table above, with `fail-fast: false`:
   - `cargo build --release --locked --target <target> -p igloo-cli -p igloo-mcp`
   - Run `igloo --version`, except for the one macOS target the runner may not be able to run.
   - Pack the archive and upload it with `actions/upload-artifact`.
3. **Release**, one job that needs all builds:
   - Download the archives and write `SHA256SUMS` with `sha256sum igloo-*.tar.gz`.
   - Sign that file (below).
   - Create a **draft** GitHub release with the archives, `SHA256SUMS` and
     `SHA256SUMS.sigstore.json`. A person publishes it.

Pin every action to a commit hash. The workflow's default is `permissions: contents: read`; only
the release job gets more:

```yaml
permissions:
  contents: write # create the release
  id-token: write # prove to Sigstore which workflow this is
```

Actions minutes are free for public repositories. If the repository becomes private, the macOS
jobs cost ten times the Linux ones, so release seldom rather than on every push.

## Signing

`cosign` signs without a key to keep or lose. GitHub vouches for the workflow, Sigstore issues a
certificate that lasts minutes, and the signature is entered in a public log.

```sh
cosign sign-blob --yes --bundle SHA256SUMS.sigstore.json SHA256SUMS
```

Signing the one checksum file covers every archive. The log is public and permanent: it shows the
repository's name, the workflow and the tag.

## Checking a download

```sh
cosign verify-blob SHA256SUMS \
  --bundle SHA256SUMS.sigstore.json \
  --certificate-identity "https://github.com/cldixon/igloo/.github/workflows/release-cli.yml@refs/tags/v<version>" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum --check --ignore-missing SHA256SUMS   # macOS: shasum -a 256 --check --ignore-missing
```

The identity names the workflow file, so renaming it changes what people have to check. The above
assumes `release-cli.yml`.

## Before the first release

- The code licence is still to be decided. Do not publish binaries without one.
- `.github/workflows/release.yml` already runs on `v*` tags for the npm packages. Either give the
  binaries their own tag prefix, or make both part of one release.
- Try the matrix once with `workflow_dispatch` and no release job.

# Releasing the `igloo` binaries

How the command-line tool is built, signed and published (IGL-36), by
[`.github/workflows/release.yml`](../.github/workflows/release.yml). Nothing here has run in GitHub
Actions yet. The same tag also builds the Python wheels, and
[`images.yml`](../.github/workflows/images.yml) builds the container images.

## What is released

One archive per platform. Each holds two programs, the README and the licence:

- `igloo`, the command. Its `igloo mcp` is an MCP server without the `query` tool.
- `igloo-mcp`, the same MCP server with `query`. Its SQL engine makes it more than twice the size.

They are **two separate cargo builds**, `-p igloo-cli` and then `-p igloo-mcp`. Built with one command,
cargo gives the code they share the features of both, and `igloo` has the SQL engine in it too.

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

Before tagging, set the same version in `Cargo.toml`, `instance/package.json` and
`appview/package.json`, and see that CI passed on that commit: the release doesn't run the tests again.

The workflow starts on a tag `v*`, checks that it matches the version, and then:

1. **Builds** both programs for each row of the table, runs `igloo --version` (except for macOS on Intel, which the runner may
   not be able to run) and packs the archives.
2. **Drafts a GitHub release** with the archives, `SHA256SUMS` and its signature,
   `SHA256SUMS.sigstore.json`. A person publishes it. Instances announce an update once it is published.
3. **Builds Python wheels**, one per platform for Python 3.10 and later. They go to PyPI only if the
   repository has an environment named `pypi`; without it they are kept as the run's artifacts. To
   switch it on, add this repository, `release.yml` and `pypi` as a
   [trusted publisher](https://docs.pypi.org/trusted-publishers/) of `igloo-data`, then make the
   environment, ideally with a required reviewer. PyPI is separate from the draft: wheels are published
   as soon as they are built or approved.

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
  --certificate-identity "https://github.com/cldixon/igloo/.github/workflows/release.yml@refs/tags/v<version>" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum --check --ignore-missing SHA256SUMS   # macOS: shasum -a 256 --check --ignore-missing
```

The identity names the workflow file, so renaming it changes what people have to check.

## Before the first release

- Settle the licence. The packages and `LICENSE` say MIT; dual MIT and Apache 2.0 is still being
  considered.
- Run the workflow once by hand (`workflow_dispatch`): it builds everything and releases nothing.
- Make the two container packages public on GitHub after their first push.

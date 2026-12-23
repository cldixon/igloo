# ❄ igloo

**A public layer over data that people keep in their own storage.**

University labs once shared datasets by pointing a web server at a folder. Igloo brings that back, with
names, versions, search, permissions and good tools, while the owner keeps the files.

```python
import igloo

table = igloo.load("cldixon.com/usbr")
```

That name gives the same, verified data wherever it is stored. `cldixon.com` is an
[AT Protocol](https://atproto.com) handle, the kind Bluesky uses, so there are no Igloo accounts.

## The three parts

- **An instance**, for each publisher. One small container beside your own bucket: a console for
  publishing, and a gate that gives readers links to the files. Descriptions live in your AT Protocol
  account and files in your bucket, so losing the instance loses nothing you published.
- **The main site.** An index of public datasets, with search, pages, an API and MCP. It never holds
  files, and loading a name you know never needs it.
- **The tools**, for reading and publishing: the `igloo` command, the `igloo-data` Python package and a
  local MCP server for AI agents. They check every byte against what the owner published.

Private datasets are shared by handle, through AT Protocol Spaces.

## Status

**Being rebuilt; not released yet.** The instance, main site and tools work together in tests on one
machine. The container images build and run. Nothing is on PyPI or ghcr.io yet, the console's pages are
being finished, and the new version hasn't been deployed. An older prototype runs at
[igloo.cldixon.dev](https://igloo.cldixon.dev). Record names (`dev.cldixon.igloo.*`) may still change.

## Read on

| For               |                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| Loading data      | [Quick start](docs/quick-start.md)                                                             |
| Publishing data   | [Run an instance](docs/run-an-instance.md), [updates and backups](docs/updates-and-backups.md) |
| Security          | [Who holds which key](docs/security.md)                                                        |
| Deploying         | [Railway](deploy/railway/README.md), [Docker Compose](deploy/compose/README.md)                |
| Running the index | [The main site](docs/main-site.md)                                                             |
| The exact format  | [The spec](docs/spec/format.md)                                                                |

## Working on it

| Path        | What                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| `crates/`   | Rust: the library, the `igloo` command, the MCP server and the Python package                                |
| `instance/` | The instance's server and console ([API](instance/docs/console-api.md), [gate](instance/src/gate/README.md)) |
| `appview/`  | The main site ([README](appview/README.md))                                                                  |
| `packages/` | TypeScript shared by both                                                                                    |
| `deploy/`   | Container images and recipes                                                                                 |
| `spec/`     | Test files that both languages must pass                                                                     |

You need [Bun](https://bun.sh), Node 22.22.3 or later, Rust 1.95 or later, and, for the storage tests,
`go install github.com/versity/versitygw/cmd/versitygw@latest`. The Python part uses
[uv](https://docs.astral.sh/uv/).

```sh
bun install
bun run check                         # everything CI runs, or check:ts, check:rust, check:python
bun run --cwd instance dev --local    # an instance with a bucket and accounts on this machine
```

[MIT licensed](LICENSE).

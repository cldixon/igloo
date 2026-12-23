# ❄ igloo

**Personal data spaces, joined by AT Protocol.**

Everyone hosts their own datasets on their own Cloudflare account. A shared AppView lets people find them. Think of the directory listings early ML research shared datasets from, plus decentralized identity and an API agents can use.

## Two layers

```
  instances (one per owner, self-deployed)            the shared social layer
 ┌──────────────────────────┐   publish    ┌─────┐   Jetstream  ┌───────────────────┐
 │ alice's igloo (R2 + D1)  │────record───▶│ PDS │─────────────▶│ AppView           │
 └──────────────────────────┘              └─────┘              │  feed · search    │
 ┌──────────────────────────┐   publish    ┌─────┐              │  data dir pages   │
 │ bob's igloo              │────record───▶│ PDS │─────────────▶│  maintainers      │
 └──────────────────────────┘              └─────┘              └───────────────────┘
        ▲  data files are downloaded straight from each instance, never from the AppView
```

**Instances: the decentralized network.** Each owner deploys their own instance into their own Cloudflare account. Files live in the owner's R2 bucket; the instance serves a public listing, downloads, an admin panel, a REST API and an MCP endpoint. The unit of content is a **data dir**: data files, a README and a license, each file hashed with sha256. Nobody else hosts your data, and you can leave at any time.

**The AppView: the shared social layer.** Publishing a data dir writes a small `dataDir` record to the owner's AT Protocol repo (their PDS). The record describes the data and points at the instance; it never contains it. The AppView reads those records from the network and serves one feed across every instance, with search and pages for each data dir, instance and maintainer. It never stores or proxies data files.

Identity is your AT Protocol account (Bluesky or any PDS), so there are no igloo accounts. In the browser, DuckDB queries files straight from an instance, reading only the byte ranges it needs. No igloo server runs a query.

## Run your own

An instance is one server and one private S3-compatible bucket (Cloudflare R2, AWS S3, Railway, MinIO and others). It is set up with environment variables only; [docs/spec/format.md](docs/spec/format.md), section 7, lists them. Its database is one SQLite file under `IGLOO_DATA_DIR`, and everything published can be rebuilt from your account and your bucket if it is lost.

```bash
bun install
bun run --cwd instance build    # the pages
IGLOO_PUBLIC_URL=https://data.example.com IGLOO_SECRET=... IGLOO_S3_BUCKET=... bun instance/src/server.ts
```

Open `/admin`, sign in with your AT Protocol handle and enter the setup code from the server's log. That account becomes the owner.

To try it with a bucket and accounts on your own machine: `bun run --cwd instance dev --local`.

## Status

This is a working prototype. Records use the `dev.cldixon.igloo.*` namespace and the AppView runs at [igloo.cldixon.dev](https://igloo.cldixon.dev); both move to `social.igloo.*` / `igloo.social` at a planned reset, and everything published before then is wiped. The design is in the [igloo Network Design](https://claude.ai/artifact/HMW8j1kyFnSLYmxThUVDPz).

## This repo

| Path                    | What                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `instance/`             | The instance server and its pages ([API](instance/docs/console-api.md), [gate](instance/src/gate/README.md)) |
| `appview/`              | The AppView Worker                                                                                           |
| `packages/`             | The lexicon, storage, Spaces, shared server plumbing and the in-browser query panel                          |
| `cli/`, `skills/igloo/` | A Go CLI and an agent skill                                                                                  |

```bash
bun install && bun run check   # everything CI runs
```

[docs/reference.md](docs/reference.md) has the configuration, API, MCP tools, CLI and release process. [docs/runbook.md](docs/runbook.md) covers deploying and testing the network.

MIT licensed.

# igloo — development notes

## Source of truth

1. The **architecture and build plan**: https://claude.ai/artifact/D4s5ruQxbE9MLnu56pnwYc
   (it replaces the igloo Network Design v0.2).
2. **`docs/spec/format.md`**: the exact contract between the parts (names, records, manifest,
   locations, gate, instance API, main site API, settings, code layout). Read it before writing
   code. If code and the spec disagree, fix one of them in the same change.
3. `spec/fixtures/`: test files the Rust and TypeScript suites must both pass.

Work is tracked in Linear, project "Build Igloo end to end" (issues `IGL-n`).

## What igloo is

A public layer over data people keep in their own storage. Each publisher runs an **instance**
(one container: console plus gate, a SQLite file, any S3-compatible bucket). Dataset records live
in the owner's AT Protocol PDS; private datasets live in AT Protocol Spaces. Igloo's **main site**
(the AppView) only indexes, searches and displays public records. A **Rust client** (library, CLI,
MCP server, Python package) resolves names, reads and verifies data, and publishes.

## Rules the design must keep

- Dataset records live in the owner's PDS, never only in a database Igloo or an instance keeps.
- A file is identified by its hash. A location is a hint.
- Access is decided by AT Protocol identity and Spaces, not Igloo accounts.
- Loading a known public dataset never needs the main site.
- File contents never pass through the main site.
- The main site has no access to anyone's bucket. A bucket key never goes in a PDS, a Space, a
  record, the database, a browser, a log or an error message.
- Losing an instance never loses published data: it rebuilds from the bucket and the PDS.
- Records are triggers, the PDS is truth: events and notify calls only cause a re-fetch.
- Schemas are measured, never guessed. No igloo server computes queries.
- Every bucket operation names an owner and a connection, even with one of each. Finding a
  credential is separate from using it. The gate checks permission against the owner of the
  connection, never a built-in owner. Storage and gate tests use two owners and two buckets.
- Uploads to Igloo's own storage (many-account mode) are built but off by default, refused by the
  server as well as hidden, with tests for both states.
- Text from records is untrusted: render as text, never `{@html}`; no remote images in READMEs.
- Never edit a shipped migration; only add. Migrations apply themselves on start.

## State of the branch

`claude/project-thread-jhz3zc` is the integration branch for the whole rebuild. `main` is the old
Cloudflare Workers prototype, still live at `data.cldixon.dev` and `igloo.cldixon.dev`; merging to
main under `appview/` or `packages/` deploys the live AppView, so nothing merges there until CL
has reviewed. Changing production (domains, live keys, retiring Workers) needs CL's yes.

On this branch the Cloudflare Worker builds, `cf`/`wrangler`, Miniflare, D1 and R2 bindings are
gone. Both servers run on **Bun** in containers, with `bun:sqlite` and any S3-compatible bucket.
Details settled while building are sections 9 to 11 of the spec; the later one wins.

Open decisions (CL's): the final namespace (keep `dev.cldixon.igloo` behind the one `NAMESPACE`
constant per language), the code licence, whether `igloo search` includes private data by default
(build it as yes, labelled, with `--public`).

## Layout

See `docs/spec/format.md` section 8. Short version: `crates/` (Rust: `igloo-core`, `igloo-cli`,
`igloo-mcp`, `igloo-python`), `packages/` (`lexicon`, `storage`, `spaces`, `platform`, `ui`,
`query`), `instance/` (server, `src/gate/`, `web/` console), `appview/` (main site server and
`web/` pages), `deploy/` (Dockerfiles and recipes), `spec/fixtures/`, `experiments/` (standalone
tests that settled design questions; never shipped; `spaces-gate/` is the reference for how Spaces
calls work).

## Tooling

- **Bun** workspace with the isolated linker (`bunfig.toml`). `bun run check` at the root runs
  CI's checks except the image builds. **Prettier** for formatting (`bun run format`).
- **Rust**: one workspace at the repo root (`Cargo.toml`, `crates/*`). `cargo fmt`, `cargo clippy
  --all-targets -- -D warnings` and `cargo test` must pass. Keep the AT Protocol library behind a
  thin wrapper module.
- **Suites**, from the root, all local. While fixing, run only what failed.
  - TypeScript: `bun run check:ts` (format, types, build, `bun test`); one part:
    `bun test instance`.
  - Rust: `bun run check:rust`. Python: `bun run check:python` (needs `uv`).
  - `scripts/e2e-local.sh`: the CLI, Python package and MCP server against a real instance,
    bucket and PDS. `--more` adds `crates/igloo-cli/tests/e2e.rs`.
  - The console in a browser: `bun run --cwd instance build && bun run --cwd instance/web e2e`.
    Needs Playwright with Chromium. Not in CI.
- Tests use real things: a SQLite file, a local S3 server (versitygw, looked for on `PATH` and at
  `~/go/bin/versitygw`), local PDSes. `@atproto/dev-env` runs under **Node, not Bun**, so tests
  start it as a child process. Test DIDs must be valid (`did:plc:` + 24 base32 characters,
  `a-z2-7`).
- **One design system, `@igloo/ui`**: Tailwind v4 tokens in `igloo.css`, Svelte 5 components.
  Pages compose its components rather than styling their own. Two themes: `borealis` (main site)
  and `night` (instances); see `packages/ui/README.md`.
- SvelteKit (Svelte 5) for both web UIs: `instance/web/` is a client-rendered SPA the server
  sends as static files; `appview/web/` is server-rendered.
- **Minimize what an owner has to do.** Setup is: deploy the recipe, sign in, enter the setup
  code. Before adding any owner-facing requirement, check it is truly needed; optional things
  fail soft.
- No owner-specific values and no secrets in this repo.
- **Conserve GitHub Actions minutes.** Push in batches; run the checks locally first. Commit
  history doesn't need to be tidy.
- OAuth sign-in only works locally on `http://127.0.0.1:<port>` (loopback clients), not
  `localhost`.
- Don't `pkill -f` with a pattern that also matches your own shell command.

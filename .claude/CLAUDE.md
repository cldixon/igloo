# igloo: development notes

## Source of truth

**`docs/spec.md`** says what Igloo is, its rules, addresses, API, settings, command line and MCP
tools. `packages/api/src/index.ts` has the API's shapes; `spec/fixtures/api/` has examples both the
TypeScript and the Rust suites read. If code and the spec disagree, fix one of them in the same
change.

## What igloo is

A clean layer over the files already in someone's own object storage. One container, one owner:
connect a bucket (read-only by default), pick folders, and each is a dataset with an address, a page,
an API, a command line and an MCP server. No files are copied or re-uploaded.

Design rules are section 1 of the spec. The ones most easily broken: never delete an owner's file;
never write on a read-only connection; a bucket key never leaves the server or shows up in a log; a
private dataset and a missing one answer the same.

## History

1. A Railway MVP, then a Cloudflare Worker over one R2 bucket. Release 0.1.0 on npm.
2. A network joined by AT Protocol: records, versions, a main site, private sharing by identity. It
   is complete on the branch `claude/project-thread-jhz3zc` (commit `3221230`). Don't delete it: the
   social layer returns later, on top of what is here.
3. This: a self-hosted instance, tighter.

## Layout

People call one self-hosted instance "an igloo"; text they read says that. Code says `instance`.

- `instance/`: the server (Bun, Hono, one SQLite file). `instance/web/`: its pages, a SvelteKit SPA
  served as static files. `instance/scripts/pack.ts` makes the npm packages: `@igloo-data/instance` and
  `create-igloo` (`instance/create-igloo/`).
- `packages/`: `api` (shapes), `storage` (S3), `platform` (SQLite, migrations, secrets, rate limits),
  `ui` (design system), `query` (DuckDB in the browser).
- `crates/`: `igloo-core` (client library), `igloo-cli` (the `igloo` program, with MCP in it),
  `igloo-python` (PyPI `igloo-data`).
- `deploy/`: Dockerfile, Railway and Compose. `site/`: the landing page and docs (Astro, on
  Cloudflare), at `igloo.cldixon.dev`.

## Tooling

- **Bun** workspace with the isolated linker. `bun run check` at the root runs CI's checks except the
  image. Prettier for formatting. Rust: `cargo fmt`, `clippy -D warnings`, `cargo test`.
- Tests use real things: a SQLite file and a local S3 server (versitygw, on `PATH` or at
  `~/go/bin/versitygw`; `go install github.com/versity/versitygw/cmd/versitygw@v1.12.0`).
- While fixing, run only what failed.
- One design system, `@igloo/ui`: tokens in CSS, Svelte 5 components. Pages compose its components
  rather than styling their own.
- Never edit a shipped migration; only add. Migrations apply themselves on start.
- Minimize what an owner has to do. Everything optional fails soft.
- No owner-specific values and no secrets in this repo.
- Conserve GitHub Actions minutes: run checks locally, push in batches.
- Text from buckets is untrusted: never `{@html}` it, no remote images in READMEs.
- Don't `pkill -f` with a pattern that also matches your own shell command.

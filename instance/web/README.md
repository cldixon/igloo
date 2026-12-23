# @igloo/instance-web

The instance's pages: a client-rendered SvelteKit app that `instance/src/static.ts` serves from `build/`, made from the shared design system in `packages/ui`.

- `/` and `/d/<slug>`: the public datasets, for anyone. `?owner=<did>` where many accounts share an instance; `?version=<n>` for an older version.
- `/admin`: the owner's datasets, or the sign-in form. After claiming, `/admin/setup` runs the self-test.
- `/admin/new`, `/admin/d/<slug>`: making a dataset, and everything about one (files, details, members, versions, locations, unpublishing).
- `/admin/settings`, `/admin/log`, `/admin/accounts` (admins of a shared instance).

The routes it calls are in [`../docs/console-api.md`](../docs/console-api.md). In `src/lib`, `errors.ts` explains every error code (a test compares it with that document), `uploads.svelte.ts` sends files straight to the bucket, and `measure.svelte.ts` counts rows and columns of CSV and JSON files with DuckDB, which loads from cdn.jsdelivr.net.

Run it with `bun run dev` in `instance/`. To drive the built pages in Chromium against a real server, bucket and account servers:

```sh
bun run --cwd instance build && bun run --cwd instance/web e2e
```

That needs `versitygw`, Node, and Playwright with Chromium where `require("playwright")` finds it. Screenshots go to `.screenshots/` at the root.

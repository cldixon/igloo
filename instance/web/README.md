# @igloo/instance-web

The instance's pages: a client-rendered SvelteKit app that the server hands out from `build/`, made from the design system in `packages/ui`. It uses only the public API (`docs/spec.md`, section 4) through `src/lib/api.ts`.

- `/`, `/<dataset>/<folder>/` and `/s/<share>/`: what visitors see.
- `/setup`, `/login` and `/connect`: becoming the owner, signing in, and allowing a command line.
- `/admin`: the console. `/admin/buckets/new` connects storage. What it knows about each provider is in `src/lib/providers.ts`, and `src/lib/paste.ts` reads whatever the owner pastes. A pasted secret lives in that page's form and in the check and save requests, and nowhere else.

Queries run in the browser with DuckDB, which loads from cdn.jsdelivr.net.

Run it with `bun run dev` in `instance/`. To drive the built pages in Chromium against a real server and bucket:

```sh
bun run --cwd instance build && bun run --cwd instance/web e2e
```

That needs `versitygw`, and Playwright with Chromium where `require("playwright")` finds it. Screenshots go to `.screenshots/` at the root.

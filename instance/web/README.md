# @igloo/instance-web

The instance's pages: a client-rendered SvelteKit app that `instance/src/static.ts` serves from `build/`, made from the shared design system in `packages/ui`.

- `/` and `/d/<slug>`: the public datasets, for anyone.
- `/admin`: the owner's console. For now only signing in, claiming and a list.

The routes it calls, and what is still to be built, are in [`../docs/console-api.md`](../docs/console-api.md). Run it with `bun run dev` in `instance/`.

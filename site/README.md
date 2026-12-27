# Igloo's website

The landing page (`/`) and the docs (`/docs/`) for `igloo.cldixon.dev`, built with
[Astro](https://astro.build) and [Starlight](https://starlight.astro.build) and served as static files by
a Cloudflare Worker, `igloo-site`. It has its own `bun.lock` and isn't part of the root workspace.

```sh
bun install
bun run dev
bun run build     # fails on a broken link between docs pages
bun run check     # types
bun run deploy    # needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, or `bunx cf auth login`
```

- **Pages:** `src/pages/index.astro`, and `src/content/docs/docs/`.
- **Look:** the tokens in `../packages/ui/src/tokens.css`, which each igloo's own pages use too. `docs.css` maps
  Starlight's colors onto them.
- **The code on the landing page** is in `src/snippets.ts`. Keep it the same as the docs.

## Before the first release

`UNRELEASED` in `src/consts.ts` says so on the landing page and keeps search engines out. Docs pages mark
steps that aren't settled with `<Pending>`. Setting `UNRELEASED` to `false` fails the build while any
`<Pending>` is left.

The site is at the Worker's `workers.dev` address until then. `igloo.cldixon.dev` still belongs to the old
Worker, `igloo-appview`. To move it, add `domains: ["igloo.cldixon.dev"]` to `cloudflare.config.ts` and
deploy, after removing it from `igloo-appview`. That Worker's deploy workflow on `main`
(`deploy-appview.yml`) must be gone first, or it will take the address back.

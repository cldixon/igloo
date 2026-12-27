# @igloo-data/instance

[Igloo](https://github.com/cldixon/igloo) as a package: a clean layer over the files in your own object
storage. It holds the server and its pages, and runs on [Bun](https://bun.sh).

Start with a folder of your own:

```sh
bun create igloo my-igloo
cd my-igloo
bun run start
```

Or without one, `bunx @igloo-data/instance`. It answers on http://localhost:8080 and prints a setup
code. Names, tokens and bucket connections are kept in `data/`; your files stay in your buckets.

- `igloo.yaml`, if the folder has one, declares buckets
  ([example](https://github.com/cldixon/igloo/blob/main/deploy/igloo.example.yaml)). They can also be
  connected on the page.
- Every other setting is an environment variable, and optional
  ([the list](https://github.com/cldixon/igloo/blob/main/docs/spec.md#6-running-it)).

Versions before 0.3 ran on Cloudflare Workers and are a different program.

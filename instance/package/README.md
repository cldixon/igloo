# @igloo-data/instance

An [igloo](https://github.com/cldixon/igloo) instance on Cloudflare: publish datasets from your own R2 bucket, in public or for the people you choose. Your AT Protocol account (Bluesky works) is how you sign in, and holds the record of what you publish.

Start one with:

```bash
bun create igloo my-igloo
```

That makes a folder with your settings (`igloo.config.json`) and this package as a dependency, and walks you through setup. Inside it:

| Command           | What it does                                                                     |
| ----------------- | -------------------------------------------------------------------------------- |
| `bun run setup`   | Ask for your settings, create the R2 bucket, write `igloo.config.json`           |
| `bun run deploy`  | Deploy the Worker. The first deploy also prints the setup code that claims it    |
| `bun run secrets` | Set and print a new setup code                                                   |
| `bun run dev`     | Run it on http://127.0.0.1:8787 (`bun run dev --local`: with a simulated bucket) |

It is one Worker with one Durable Object, which holds the instance's SQLite database, and your R2 bucket. All of it works on Cloudflare's free plan.

## Updating

```bash
bunx create-igloo@latest --update
bun run deploy
```

The database updates itself.

### From 0.1

Version 0.2 is a new igloo: private sharing, versions, a new console and a new format for what is published. The same two commands update the folder, and the deploy prints a new setup code. Then open `/admin`, sign in and enter it.

- **Your files stay where they are** in the bucket. Nothing in it is changed or deleted.
- **Datasets have to be published again.** Make a dataset in the console and add its files from the bucket; they aren't uploaded again. Until then, the old pages and download addresses don't work.
- The old D1 database is no longer used and isn't deleted. Once you're happy with the new version you can delete it, and the Worker's `SETUP_CODE` and `OAUTH_SIGNING_KEY` secrets.

The package ships a prebuilt Worker and its pages; the source is in the igloo repo.

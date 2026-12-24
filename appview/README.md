# The main site

Igloo's index: search, dataset and owner pages, a JSON API, MCP and moderation. One Bun process with one SQLite file. It reads public dataset records from their owners' PDSes and never stores, proxies or accepts files.

```sh
bun install
cd appview
bun run build        # pages, then dist/server.js
IGLOO_PUBLIC_URL=http://127.0.0.1:8080 \
IGLOO_SECRET=$(openssl rand -hex 32) \
IGLOO_DATA_DIR=./.data \
IGLOO_ADMIN_DIDS=did:plc:… \
bun dist/server.js
```

`bun run dev` does the same from source and restarts on changes to the server. `dist/` runs on its own, without `node_modules`. Sign-in works locally only on `http://127.0.0.1:<port>`.

## Settings

The ones in [the spec](../docs/spec/format.md), section 7, plus:

| Variable                                                       | Meaning                                                                                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `IGLOO_JETSTREAM`                                              | `on` connects to Jetstream. Anything else leaves it off.                                                                              |
| `IGLOO_JETSTREAM_MAX_KBPS`                                     | Ceiling on what Jetstream may send, averaged over a minute. Default 16. Above it, the consumer disconnects until the server restarts. |
| `IGLOO_RELAY_URL`                                              | Asked once a day which repos hold igloo records. Default `https://relay1.us-east.bsky.network`. Empty: only known owners are checked. |
| `IGLOO_CLIENT_IP_HEADER`                                       | Header in which a trusted proxy puts the caller's address, for rate limits. Default: `x-real-ip` on Railway, otherwise none.          |
| `IGLOO_MAX_DATASETS_PER_OWNER`, `IGLOO_MAX_VERSIONS_PER_OWNER` | How much of one approved account is indexed. Default 200 and 2000.                                                                    |
| `IGLOO_PLC_URL`, `IGLOO_HANDLE_RESOLVER`                       | Other identity servers, for development.                                                                                              |
| `IGLOO_ALLOW_LOOPBACK`                                         | `1` allows PDSes on this machine. Development only.                                                                                   |

## What strangers can store

Accounts are free to make, so until an admin approves one, only 10 of its datasets and 20 of its versions are indexed, and at most 2,000 accounts wait for approval at a time. After that new ones are left out, with a line in the log, until the queue is shorter; the daily check picks them up. Approving an account fetches the rest of its records. No record over 256 KB is kept.

## Jetstream

Off unless `IGLOO_JETSTREAM=on`. Without it, an instance's `notifyRecord` call and the daily check still find everything.

The default endpoint sends only commits to igloo's own collections, so an idle stream is silent. Handle changes and closed accounts are noticed by the daily check. The older `/subscribe` can be set as `IGLOO_JETSTREAM_URL` and hears those within seconds, but it also sends every other account's on the network: about 5.5 KB/s, or 14 GB a month, none of it igloo's.

## What must be backed up

The index can be rebuilt from the network. The moderation tables (`publishers`, `hidden_datasets`, `moderation_log`, `reports`) can't: they are the only copy of who was approved and what was hidden.

## Rules the code keeps

- The public sees only what `src/queries.ts` returns, and it reads only the `visible_*` views. Pages, API and MCP all go through it.
- Only `src/moderation.ts` writes decisions. Indexing never does, so no rebuild can undo one.
- What is indexed always comes from the owner's PDS. Hints, from `notifyRecord` or Jetstream, only say where to look.
- READMEs are formatted only in the reader's browser. Hostile Markdown can take a few hundred milliseconds, which on the server would hold up everyone.
- Text from records is untrusted: rendered as text, and in MCP answers kept in a marked block.
- Images in READMEs become links. Avatars are the exception: they load from Bluesky's CDN, at an address built here from the owner's DID and the blob's hash.

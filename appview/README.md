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
| `IGLOO_MAX_DATASETS_PER_OWNER`, `IGLOO_MAX_VERSIONS_PER_OWNER` | How much of one account is indexed. Default 200 and 2000.                                                                             |
| `IGLOO_PLC_URL`, `IGLOO_HANDLE_SERVICE`                        | Other identity servers, for development.                                                                                              |
| `IGLOO_ALLOW_LOOPBACK`                                         | `1` allows PDSes on this machine. Development only.                                                                                   |

## Jetstream

`/subscribe`, the default, sends every account's identity and account events to every subscriber whatever collections it asks for: about 5.5 KB/s, or 14 GB a month, none of it igloo's. The newer endpoint can leave them out, and an idle stream is then silent:

```
IGLOO_JETSTREAM_URL=wss://jetstream2.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents
```

The consumer speaks both. With the newer one, handle changes and closed accounts are noticed by the daily check instead of within seconds.

## What must be backed up

The index can be rebuilt from the network. The moderation tables (`publishers`, `hidden_datasets`, `moderation_log`, `reports`) can't: they are the only copy of who was approved and what was hidden.

## Rules the code keeps

- The public sees only what `src/queries.ts` returns, and it reads only the `visible_*` views. Pages, API and MCP all go through it.
- Only `src/moderation.ts` writes decisions. Indexing never does, so no rebuild can undo one.
- What is indexed always comes from the owner's PDS. Hints, from `notifyRecord` or Jetstream, only say where to look.
- Text from records is untrusted: rendered as text, and in MCP answers kept in a marked block.
- Images in READMEs become links. Avatars are the exception: they load from Bluesky's CDN, at an address built here from the owner's DID and the blob's hash.

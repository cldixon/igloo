# @igloo/spaces

Every call Igloo makes to AT Protocol Spaces from TypeScript, and a local network to test against.
Spaces are in beta: when they change, this package should be the only TypeScript that has to.

| File         | For                                                                       |
| ------------ | ------------------------------------------------------------------------- |
| `owner.ts`   | the instance: a dataset's Space, its records and its member list          |
| `gate.ts`    | the gate: is the holder of this one-time token allowed to read, now?      |
| `reader.ts`  | a reader: one-time tokens, and reading records with a credential          |
| `scopes.ts`  | the OAuth permissions each side must ask for                              |
| `support.ts` | whether a PDS has Spaces at all                                           |
| `testing.ts` | `@igloo/spaces/testing`: two real PDSes, and signing in without a browser |

Calls to the signed-in account's own PDS take a `PdsCall`. From an OAuth session:

```ts
const call = pdsCall((path, init) => session.fetchHandler(path, init));
```

## Tests

`bun test` here or at the root. The PDS doesn't run under Bun, so `startTestNetwork()` runs it in a
`node` process (22.22.3 or newer, on `PATH` or in `IGLOO_TEST_NODE`) and talks to it over HTTP.
It must be the same Node version that was on `PATH` during `bun install`, which fetches a native
SQLite build for it.

## The network on its own

For tests in other languages:

```sh
node packages/spaces/scripts/dev-network.ts
```

It prints one line of JSON when ready, then stays up until it is killed. The shape is `NetworkInfo`
in `testing.ts`: the servers, and three accounts with their DIDs, passwords and session tokens. With
`--stop-with-stdin` it also stops when its standard input closes.

The handles (`maya.test`, `sam.test2`) are not in DNS and have no HTTPS site, so a client that
resolves names itself needs two settings:

- **handle to DID**: `GET <handleResolver>/xrpc/com.atproto.identity.resolveHandle?handle=maya.test`.
  Either server answers for every account. `GET /.well-known/atproto-did` with a `Host: maya.test`
  header also works, on the account's own server only.
- **DID to PDS and keys**: `GET <plcUrl>/<did>`, in place of `https://plc.directory`.

All URLs are plain `http://localhost:<port>`.

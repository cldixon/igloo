# The gate

The gate turns "I may read this" into links to files that work for a few minutes. It is the only way
to an owner's files for anyone but the owner. `docs/spec/format.md` section 4 (with section 9) is
its contract.

It is given, and imports, nothing else of the instance:

| It gets           | So it can                                                                                                        | And can't                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `published`       | look up a published dataset by owner and name; its records and manifest are read only once the reader may see it | see drafts, or list what an owner has      |
| `readers`         | read, and sign a link for, one object by key                                                                     | list a bucket, write, or reach credentials |
| `resolvePds`      | find an owner's PDS from their DID                                                                               | be told a PDS by a request                 |
| `checkDelegation` | ask that PDS whether a token's holder may read                                                                   | decide on its own, or remember the answer  |

## Rules

1. **Refuse by default, always the same way.** Every refusal is `404 {"error":"NotFound"}`, with the
   same headers and body: no such owner, dataset, version or file, no permission, a malformed or
   oversized request, a broken bucket. The reason goes only to the owner's gate log. A token for a
   dataset that doesn't exist is still sent to the owner's PDS, so that timing doesn't tell a private
   dataset from none. The one other answer is `429 {"error":"RateLimited"}` with `retry-after`: it
   comes either before anything is looked up, or after permission was given, so it reveals nothing.
2. **Only files named in a published manifest.** The manifest's bytes are checked against the hash in
   the version record, and it must name this owner, dataset and version. Nothing is listed.
3. **Ask the owner's PDS every time.** For a private dataset the reader's one-time token goes to the
   owner's PDS. Only a yes counts, and it isn't cached, so removing someone stops their next request.
4. **Every lookup names an owner.** There is no default owner, and storage, manifest and permission
   must all belong to the one asked for.
5. **Links are short and narrow.** GET only, one object, `IGLOO_LINK_SECONDS` (300 by default), and never more than an
   hour, whatever the setting says.
6. **Log who and what, never secrets.** Owner, dataset, version, number of files, reader and reason.
   Never a token, a link or a bucket key. The last 10,000 entries with a reader and the last 10,000
   without one are kept for each owner.
7. **Nobody gets the whole server.** Each caller has an allowance of requests and of links
   (`instance/src/client.ts`). Behind a proxy, set `IGLOO_CLIENT_IP_HEADER` to the header it puts the
   caller's address in; otherwise all callers share one larger allowance.

Files streamed through this server (`IGLOO_STREAM=1` or `?stream=1`) come from the console's own
origin, so they are always sent as downloads that can't run.

# Igloo format and interfaces, v1

This is the contract every part of Igloo builds against: the Rust client (`crates/`), the instance
(`instance/`), the main site (`appview/`) and the shared TypeScript packages. The
[architecture and build plan][plan] says why; this file says exactly what. Where code and this file
disagree, fix one of them in the same change. `spec/fixtures/` holds test files that both the Rust
and TypeScript suites must pass.

Words: **owner** is the AT Protocol account a dataset belongs to. **Instance** is the owner's
container (console plus gate). **Main site** is Igloo's index and website. **Reader** is anyone
loading data.

## 1. Names

```
<authority>/<dataset>[@<ref>]
```

- `authority` is a handle (`cldixon.com`) or a DID (`did:plc:…`, `did:web:…`).
- `dataset` is a slug: `^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$`.
- `ref` is one of: `latest` (the default), a version number (`3`), or `sha256:<64 hex>` (a manifest
  hash).
- A **pinned** name uses a DID and a manifest hash: `did:plc:abc…/usbr@sha256:9f2c…`. It never
  changes meaning. Tools print the pinned form after every load and publish.

Handles are resolved with DNS TXT `_atproto.<handle>` or `https://<handle>/.well-known/atproto-did`,
then checked against the DID document's `alsoKnownAs`. The DID document gives the PDS.

## 2. Records

Namespace: `dev.cldixon.igloo` until the final one is chosen. It is one constant per language
(`NAMESPACE` in `packages/lexicon/src/nsid.ts`, `NAMESPACE` in `igloo-core`); nothing else may
spell it out.

| Collection      | rkey                | Changes?                  |
| --------------- | ------------------- | ------------------------- |
| `<ns>.dataset`  | the dataset slug    | yes                       |
| `<ns>.version`  | `<slug>:<number>`   | never edited once written |
| `<ns>.instance` | the instance's host | yes                       |

`<ns>.notifyRecord` is an XRPC procedure on the main site, input `{ "uri": "at://…" }`.
The old `<ns>.dataDir` record is retired; nothing reads or writes it.

Readers ignore unknown fields. All times are RFC 3339 with an offset.

### dataset

```jsonc
{
  "$type": "dev.cldixon.igloo.dataset",
  "name": "usbr", // required, equals the rkey
  "title": "Reservoir storage", // optional, <= 200 chars
  "description": "…", // optional, <= 3000 chars
  "license": "CC-BY-4.0", // optional, SPDX id where one exists, <= 100 chars
  "tags": ["water", "time-series"], // optional, <= 20, each ^[a-z0-9]+(?:-[a-z0-9]+)*$ and <= 40
  "readme": "# Markdown…", // optional, <= 50,000 bytes of UTF-8 Markdown
  "locations": [
    // required, 1 to 16, in order of preference
    { "type": "https", "url": "https://pub.example.com/water" },
    { "type": "gate", "url": "https://data.example.com" },
  ],
  "latest": {
    // optional until the first version exists
    "version": 3,
    "manifest": { "sha256": "<64 hex>", "size": 1234 },
    "createdAt": "2026-12-23T18:12:00Z",
  },
  "createdAt": "2026-10-02T18:12:00Z", // required
  "updatedAt": "2026-12-23T18:12:00Z", // optional
}
```

### version

```jsonc
{
  "$type": "dev.cldixon.igloo.version",
  "dataset": "usbr", // required
  "version": 3, // required, integer >= 1; rkey is "usbr:3"
  "manifest": { "sha256": "<64 hex>", "size": 1234 }, // required
  "files": 4, // required, count
  "bytes": 617000, // required, sum of file sizes
  "rows": 120000, // optional, sum over files that report rows
  "formats": ["csv"], // optional, distinct file formats, <= 16
  "columns": [{ "name": "site", "type": "VARCHAR" }], // optional summary, <= 200
  "note": "Adds 2026", // optional, <= 1000 chars
  "createdAt": "2026-12-23T18:12:00Z", // required
}
```

`columns` is the union of the files' schemas in first-seen order, cut at 200. Types are DuckDB
type names (`BIGINT`, `VARCHAR`, `DOUBLE`, `TIMESTAMP`…), measured from the files, never guessed.

### instance

```jsonc
{
  "$type": "dev.cldixon.igloo.instance",
  "url": "https://data.example.com", // https origin, no path (http allowed for localhost / 127.0.0.1)
  "name": "Maya's data",
  "description": "…", // optional
  "createdAt": "…",
}
```

This record is always public, including for owners who publish only private data. It is how a
client finds an owner's gate from a handle alone.

### Public and private

A **public** dataset's records are in the owner's repo. A **private** dataset's `dataset` and
`version` records, with the same shapes and rkeys, are in an AT Protocol Space instead:

```
space type:  <ns>.dataset
space key:   the dataset slug
```

One Space per dataset. Its member list is who may read. Nothing about a private dataset is in the
owner's public repo, and the main site never indexes it. Every service answers the same way for a
private dataset and one that does not exist.

Write order when publishing: files, then manifest, then the `version` record, then the `dataset`
record with the new `latest`. A reader that sees `latest` can therefore always fetch it.

## 3. Manifest

One JSON document per version. Its identity is the sha256 of its exact bytes; nobody re-serialises
it. Writers emit UTF-8, no BOM, keys in the order shown, files sorted by `path` (byte order), and
two-space indentation is not required.

```jsonc
{
  "igloo": 1, // format version, required
  "owner": "did:plc:…", // required
  "dataset": "usbr", // required
  "version": 3, // required
  "createdAt": "2026-12-23T18:12:00Z", // required
  "files": [
    // required, 1 to 100,000, sorted by path, paths unique
    {
      "path": "2026/water.parquet", // required: what people see. Relative, "/"-separated,
      // no empty, "." or ".." segments, no backslash or control
      // characters, <= 1024 bytes
      "key": "igloo/v1/blobs/9f/9f2c…", // required: object key relative to a location's root
      "size": 851443712, // required, bytes
      "sha256": "<64 hex>", // required, of the whole file
      "blake3": "<64 hex>", // optional, BLAKE3 root hash of the whole file
      "outboard": { "key": "igloo/v1/outboards/<blake3>.obao", "size": 831424 }, // optional
      "format": "parquet", // optional: parquet csv tsv json jsonl arrow, or absent
      "rows": 120000, // optional
      "schema": [{ "name": "site", "type": "VARCHAR" }], // optional, <= 2000 columns
    },
  ],
}
```

A manifest is at most 64 MiB. `key` lets files already in a bucket be published without moving.

### Where things sit under a location root

```
igloo/v1/manifests/<sha256>.json        every manifest, always here
igloo/v1/blobs/<aa>/<sha256>            files uploaded through Igloo (aa = first two hex chars)
igloo/v1/outboards/<blake3>.obao        partial-read side files
<anything else>                         files a pipeline wrote, named by "key"
```

Content-addressed blobs mean a new version re-uses every unchanged file for free. A mirror copies
the same keys to another root.

### Hashes and partial reads

- `sha256` is the file's identity and is always present.
- `blake3` plus `outboard` allow checking part of a file. The outboard is the
  [bao-tree](https://docs.rs/bao-tree) **pre-order outboard** with chunk groups of 64 KiB
  (`BlockSize::from_chunk_log(6)`), without a length prefix; the length comes from `size`. Files of
  64 KiB or less need no outboard: the single group's hash is the root.
- The Rust client writes `blake3` and `outboard` on publish. The console writes `sha256` always and
  the others when it can; they are optional.
- A client reading part of a file with an outboard verifies every chunk group it uses against
  `blake3`. Without an outboard it either fetches the whole file and checks `sha256` (the default up
  to 256 MiB), or fails, unless the caller passed an explicit "unverified" option.
- A whole-file read always checks `sha256`.

## 4. Locations

A location is a hint about where the bytes are. A file is identified by its hash, so a client may
try locations in any order and must verify whatever it gets.

### `https`

A public root. No authentication, plain GET with `Range`.

```
manifest:  <url>/igloo/v1/manifests/<sha256>.json
file:      <url>/<key>          (each path segment percent-encoded)
```

### `gate`

An instance. `url` is its origin. All gate routes are under `/igloo/v1` and send
`cache-control: no-store` and permissive CORS (`access-control-allow-origin: *`, no credentials).

**`GET /igloo/v1/info`**

```json
{ "igloo": 1, "software": "0.2.0", "mode": "single", "owner": "did:plc:…", "uploads": false }
```

`owner` is absent in many-account mode.

**`POST /igloo/v1/links`** turns permission into short signed links.

```jsonc
// request
{
  "owner": "did:plc:…",
  "dataset": "usbr",
  "manifest": "<sha256>",               // optional; default is the latest version
  "files": ["2026/water.parquet"],      // paths, or "*" for all (at most 10,000 per request), or []
  "outboards": true,                    // optional, also return outboard links
  "delegationToken": "<jwt>"            // required for private datasets, ignored for public ones
}
// response 200
{
  "expiresAt": "2026-12-23T18:17:00Z",
  "dataset": { … },                     // the dataset record
  "version": { … },                     // the version record that names this manifest
  "manifest": { "sha256": "…", "size": 1234, "url": "https://…signed…" },
  "files": [
    { "path": "2026/water.parquet", "sha256": "…", "size": 851443712,
      "url": "https://…signed…", "outboardUrl": "https://…signed…" }
  ]
}
```

Rules, which the gate module's tests must show:

1. Refuse by default. Every refusal is `404 {"error":"NotFound"}` with an identical body, whether
   the owner, dataset, version, file or permission is the thing missing. The reason goes to the
   gate's own log only. Malformed JSON and oversized bodies (over 256 KiB) get the same answer.
2. Serve only files named in a manifest that a published version of that dataset points to. The
   gate checks the manifest's bytes against its hash before using it. It never lists a bucket.
3. For a private dataset, the reader's client first gets a one-time token from the **reader's**
   PDS (`com.atproto.space.getDelegationToken?space=<space>`). The gate sends it to the **owner's**
   PDS (`com.atproto.space.authorizeSpaceSync` with a fresh throwaway key). A success means yes; the
   credential that comes back is dropped. The gate asks every time and caches nothing, so removing
   a member stops new links at once.
4. The gate accepts permission only for a connection's own owner. In single mode that is the one
   owner. Every lookup is by `(owner, dataset)`; there is no code path with an implied owner.
5. Links are for GET, cover one object and expire in 5 minutes (`IGLOO_LINK_SECONDS`, at most 3600).
6. The gate logs who asked (the token's issuer) and for what. It never logs a token, a link's
   signature or a bucket key.

Private reads in v1: the client takes the `dataset` and `version` records from this response. Reading
them straight from the owner's PDS with a Space credential is a later addition behind the client's
AT Protocol wrapper; the format does not change.

**`GET` or `HEAD /igloo/v1/files/<owner did>/<dataset>/<ref>/<path…>`** serves one file of a
**public** dataset, for browsers and tools that want a plain URL. `ref` is `latest`, a version
number or `sha256:<manifest>`. `HEAD` is answered by the gate from the manifest (`content-length`,
`accept-ranges: bytes`, `etag: "<sha256>"`). `GET` redirects (302) to a signed link, or streams the
bytes with `Range` support when `IGLOO_STREAM=1` or the request has `?stream=1`. Private datasets
get the standard 404.

**`GET /igloo/v1/manifests/<owner did>/<dataset>/<ref>`** returns the manifest bytes of a public
dataset (streamed, `content-type: application/json`, `etag` the sha256).

**`GET /igloo/v1/datasets/<owner did>/<dataset>`** returns `{ "dataset": {…}, "versions": [ {…} ] }`
for a public dataset, newest version first. It is a convenience; the PDS is the truth.

### How a client loads `handle/dataset`

1. Resolve the handle to a DID and PDS.
2. `com.atproto.repo.getRecord` for `<ns>.dataset/<slug>` at the PDS. If found, the dataset is
   public: pick the version (`latest`, or `<ns>.version/<slug>:<n>`), then for each location in
   order fetch and verify the manifest, then the files. On failure, try the next location.
3. If not found and the reader is signed in: list the owner's `<ns>.instance` records, and for each
   instance ask its gate (`POST /links` with a fresh delegation token for space
   `<ns>.dataset`/`<slug>`). If every gate answers 404, report "not found, or you do not have
   access", in those words.
4. Cache by hash. Private data is cached in a separate directory that one command clears.

## 5. Instance API for tools

Used by the Rust CLI, the local MCP server and CI. Everything is under `/igloo/v1`. Authentication
is `authorization: Bearer igloo_pat_<token>`. Errors are `{ "error": "<Code>", "message": "…" }` with
an ordinary status code; these routes may be specific, because the caller already holds a token.

A **publishing token** has a name, an optional expiry, a list of dataset slugs or `["*"]`, and a
list of actions from `publish`, `share`, `read`. The owner creates and revokes tokens in the
console. Only its sha256 is stored. `read` lets a token list and read the owner's private datasets
(used by the owner's own tools; it does not replace Spaces for other people).

| Route                        | Action  | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /whoami`                | any     | `{ "owner": did, "handle": …, "token": { name, datasets, actions, expiresAt }, "readOnly": bool, "locations": [ … ] }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /uploads`              | publish | Ask for signed PUT links. Body `{ "dataset", "objects": [ { "kind": "blob"\|"outboard"\|"manifest", "sha256"?, "blake3"?, "size" } ] }`. Answer `{ "objects": [ { "key", "exists": bool, "url"?: signed PUT, "parts"?: … } ] }`. Objects that already exist return no link. Refused with `409 ReadOnly` when the bucket key is read-only. Large objects (over 64 MiB) use multipart: the answer has `"upload": { "id", "partSize", "parts": [ { "n", "url" } ] }` and the tool then calls `POST /uploads/complete` with `{ "key", "id", "parts": [ { "n", "etag" } ] }`.                                                                                                                                                                                                                                                                                   |
| `POST /publish`              | publish | Body `{ "dataset", "private": bool, "manifest": { "sha256", "size" }, "meta"?: { title, description, license, tags, readme }, "note"? }`. The manifest must already be at `igloo/v1/manifests/<sha256>.json` in the instance's bucket (put there through `/uploads` or by the pipeline's own credentials). The instance reads it, checks the hash, validates it, checks that every `key` exists with the stated size, assigns the next version number when the manifest's `version` matches it (else `409 VersionConflict` with `"expected": n`), writes the `version` record, then the `dataset` record, and for a public dataset notifies the main site. Answer `{ "name": "handle/slug", "pinned": "did…/slug@sha256:…", "version": n, "uri": "at://…" }`. A dataset's visibility is fixed when it is first published; changing it is a console action. |
| `GET /next-version?dataset=` | publish | `{ "version": n, "previous"?: { "manifest": { sha256, size } } }` so a tool can build the next manifest and skip unchanged files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GET /datasets`              | read    | The owner's datasets, public and private, with `private: bool`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `GET /members?dataset=`      | share   | `{ "members": [ { "did", "handle" } ] }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /members`              | share   | Body `{ "dataset", "add": [ handle or did ], "remove": [ … ] }`. Answer lists members and repeats the limits: new links stop at once, links already issued last up to `IGLOO_LINK_SECONDS`, records stay readable for up to 10 minutes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Everything the console's browser pages use is separate, under `/api`, behind the owner's session
cookie, and is not part of this contract.

## 6. Main site API

Public, read-only, JSON, CORS open, under `/api/v1`.

| Route                                                             | Answer                                                                                                               |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `GET /search?q=&column=&type=&format=&tag=&owner=&limit=&cursor=` | `{ "datasets": [ DatasetSummary ], "cursor"? }`. `column` matches column names, `type` a DuckDB type of some column. |
| `GET /datasets/<handle or did>/<slug>`                            | `{ "dataset": DatasetSummary, "record": {…}, "versions": [ {…} ] }`                                                  |
| `GET /owners/<handle or did>`                                     | `{ "owner": { did, handle, displayName?, avatar? }, "datasets": [ DatasetSummary ] }`                                |

```jsonc
// DatasetSummary
{
  "name": "cldixon.com/usbr", "did": "did:plc:…", "handle": "cldixon.com", "slug": "usbr",
  "pinned": "did:plc:…/usbr@sha256:…",
  "title": "…", "description": "…", "license": "…", "tags": [ … ],
  "latest": { "version": 3, "files": 4, "bytes": 617000, "rows": 120000, "formats": ["csv"],
              "columns": [ { "name", "type" } ], "createdAt": "…" },
  "locations": [ … ], "updatedAt": "…"
}
```

Only datasets from approved publishers that are not hidden appear anywhere. Text fields come from
strangers: every consumer treats them as untrusted, and both MCP servers wrap them in a marked
block.

`POST /xrpc/<ns>.notifyRecord` and Jetstream events are hints only. The site re-fetches the record
from the owner's PDS before indexing anything.

The read-only MCP endpoint is `POST /mcp` (streamable HTTP) with tools `search`, `describe` and
`locate` (the pinned name, locations and a load snippet).

## 7. Settings

Both containers are configured only by environment variables.

### Instance

| Variable                                                                                                          | Meaning                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IGLOO_PUBLIC_URL`                                                                                                | The instance's own https origin. Required.                                                                                                                            |
| `IGLOO_SECRET`                                                                                                    | At least 32 random characters. Encrypts the AT Protocol session and signing key at rest and signs cookies. Required.                                                  |
| `IGLOO_SETUP_CODE`                                                                                                | One-time code that claims a fresh instance. If unset, one is generated and printed once in the log.                                                                   |
| `IGLOO_DATA_DIR`                                                                                                  | Directory on the attached disk for the SQLite file. Default `/data`.                                                                                                  |
| `PORT`                                                                                                            | Default `8080`.                                                                                                                                                       |
| `IGLOO_S3_ENDPOINT`, `IGLOO_S3_REGION`, `IGLOO_S3_BUCKET`, `IGLOO_S3_ACCESS_KEY_ID`, `IGLOO_S3_SECRET_ACCESS_KEY` | The bucket. With no key, the AWS default credential chain is used (roles).                                                                                            |
| `IGLOO_S3_PREFIX`                                                                                                 | Optional folder inside the bucket that is the location root.                                                                                                          |
| `IGLOO_S3_FORCE_PATH_STYLE`                                                                                       | `1` for providers that need it.                                                                                                                                       |
| `IGLOO_S3_PUBLIC_URL`                                                                                             | If the root is publicly readable at this URL, public datasets also get an `https` location, listed first.                                                             |
| `IGLOO_S3_READ_ONLY`                                                                                              | `1` hides and refuses uploads.                                                                                                                                        |
| `IGLOO_LINK_SECONDS`                                                                                              | Signed link lifetime. Default 300.                                                                                                                                    |
| `IGLOO_STREAM`                                                                                                    | `1` streams files through the container instead of redirecting.                                                                                                       |
| `IGLOO_MAIN_SITE`                                                                                                 | Main site origin to notify. Default `https://igloo.cldixon.dev`. Empty disables notifying.                                                                            |
| `IGLOO_MODE`                                                                                                      | `single` (default) or `multi` (many accounts).                                                                                                                        |
| `IGLOO_UPLOADS`                                                                                                   | In `multi` mode: `off` (default) or `on`. While off the server refuses every upload and publish from accounts other than `IGLOO_ADMIN_DIDS`, and no page offers them. |
| `IGLOO_AI_KEY`                                                                                                    | Optional model key for prose drafts. Hidden without one.                                                                                                              |

### Main site

`IGLOO_PUBLIC_URL`, `IGLOO_SECRET`, `IGLOO_DATA_DIR`, `PORT`, `IGLOO_ADMIN_DIDS` (comma-separated,
who may approve publishers and hide things), `IGLOO_JETSTREAM_URL` (default in section 10),
`IGLOO_REPORT_EMAIL`.

## 8. Code layout

```
crates/igloo-core      names, records, manifests, resolve, read, verify, cache, publish client
crates/igloo-cli       the `igloo` binary (commands and the Ratatui interface)
crates/igloo-mcp       local MCP server (also `igloo mcp`)
crates/igloo-python    PyPI `igloo-data`, `import igloo`
packages/lexicon       records, names, manifest and API shapes as zod schemas; Lexicon JSON
packages/storage       S3 client built around owners and connections
packages/spaces        every call to AT Protocol Spaces from TypeScript
packages/platform      SQLite adapter, migrations, identity, XRPC, OAuth, sessions, secrets
packages/ui, query     design system and in-browser queries (unchanged role)
instance/              the instance server (Bun + Hono); the gate is instance/src/gate/
appview/               the main site server (Bun + Hono + SvelteKit pages)
deploy/                Dockerfiles, Railway and Docker Compose recipes
spec/fixtures/         shared test files
```

Both servers run on Bun. The database is one SQLite file (`bun:sqlite`) behind the same small
`prepare/bind/first/all/run/batch` interface the code already uses. Storage is S3 only. The
Cloudflare Worker builds are gone on this branch.

## 9. Details settled after the first build

These override anything above that reads differently. Both languages must match them.

**Text and numbers**

- Length limits in "chars" count Unicode code points. Integers are at most 2^53 − 1.
- A missing value is absent, never `null`. Readers reject an explicit `null`.
- Handles are case-insensitive and are lowercased when parsed. A version ref has no leading zeros
  (`@03` is invalid).

**Records and manifests**

- `key` follows the same rules as `path` (relative, no empty, `.` or `..` segments, no backslash or
  control characters, at most 1024 bytes).
- A file's `format` is any lowercase string of 1 to 32 characters `[a-z0-9]`. The ones Igloo can
  measure and scan are parquet, csv, tsv, json, jsonl and arrow; a reader treats any other value as
  "just a file" and must not reject the manifest. The same goes for `formats` on a version record,
  which writers emit distinct and in first-seen order; readers do not reject duplicates.
- `columns` on a version record is the union **by column name** in first-seen order; when a name
  appears with two types, the first type wins. Cut at 200.
- Readers skip locations whose `type` they do not know. A dataset record is invalid only if it has
  no location of a known type. Location URLs have no query, fragment or credentials.
- A client follows an `http://localhost` or `http://127.0.0.1` location only when the user has
  turned on local development (`IGLOO_ALLOW_LOOPBACK=1`). Records may contain them; a stranger's
  record must not be able to make a client call services on the reader's machine.
- `outboard` without `blake3` is ignored. An outboard whose stated size is not `(n − 1) × 64` is
  ignored too, and the file is treated as having none.

**The outboard, exactly.** The bao-tree pre-order outboard with 64 KiB chunk groups and no length
prefix. For a file of `n = max(1, ceil(size / 65536))` groups it is exactly `(n − 1) × 64` bytes:
one node per inner node of the BLAKE3 tree above group level, each the 32-byte left chaining value
followed by the 32-byte right one. Nodes are in pre-order: a node, then its whole left subtree,
then its right. A left subtree covers the largest power of two of groups strictly smaller than the
node's own count. The root node hashes to `blake3` with the ROOT flag. A file of one group has an
empty outboard, and the manifest leaves `outboard` out.

**Spaces**

- The Space of a private dataset is `at:space/<owner did>/<ns>.dataset/<slug>`. The value the PDS
  returns when the Space is created is authoritative.
- OAuth scopes, always alongside `atproto`. A collection must be named even for read-only, or
  sign-in fails with `invalid_scope`.
  - Owner (the instance): `space:<ns>.dataset?collection=<ns>.dataset&collection=<ns>.version&manage=create&manage=update&manage=delete`
    plus the repo scopes for the three public collections.
  - Reader (the client): `space:<ns>.dataset?authority=*&collection=<ns>.dataset&action=read`
- App passwords cannot call Space methods. Full password sessions and OAuth sessions can.
- Gate rule 3, more exactly: a yes is a 200 from `authorizeSpaceSync` whose body carries a
  credential for that Space. Every other answer, including `SpaceDeleted`, becomes the standard 404.
- If a dataset's Space already exists with looser rules than a member list, the instance refuses to
  publish into it and says why.

**Gate `POST /links`**

- Optional `"version": n` selects a version by number (`manifest` wins if both are sent).
- The body limit is 2 MiB. With `"files": "*"` on a dataset of more than 10,000 files the answer
  has the first 10,000 by path and `"truncated": true`; the client asks for the rest by path.

**Instance tool API**

- `POST /uploads` answers in request order. Each object has `key` and `exists`, and when it must be
  uploaded exactly one of `url` (single signed PUT) or `upload` (multipart). A single PUT also has
  `"headers": { … }` which the tool must send unchanged; they include the object's sha256 so the
  bucket rejects wrong bytes. `POST /publish` still checks every key's existence and size.
- `POST /uploads/complete` body is `{ "dataset", "key", "id", "parts" }` and answers `{ "key" }`.
- `GET /datasets` answers `{ "datasets": [ { "dataset": <record>, "private": bool } ] }`.
- `POST /members` answers `{ "members": [ … ], "limits": { "linkSeconds", "recordSeconds" } }`.
- `POST /publish` answers with `uri` naming the dataset record (`at://…`, or the Space form for a
  private dataset).

**Settings**

- `IGLOO_S3_REGION` falls back to `AWS_REGION`, `AWS_DEFAULT_REGION`, then `auto` when an endpoint
  is set.
- Signed links made from an AWS role stop working when the role's session ends, which can be
  sooner than `IGLOO_LINK_SECONDS`.
- Main site Jetstream consumer: it subscribes with `wantedCollections` set to Igloo's own
  collections and **refuses to start if that list is empty**. There is exactly one consumer per
  deployment, switched on only by `IGLOO_JETSTREAM=on` (default off, so test and preview copies
  never connect). It keeps a saved cursor, replays at most 24 hours, reconnects with capped
  exponential backoff, stores no raw events, bounds its in-memory queue, and logs event and byte
  counts every few minutes.

## 10. Details settled after the second build

**Jetstream.** The classic `/subscribe` endpoint sends every identity and account event on the
network whatever the collection filter says: measured at about 5.5 KB/s, roughly 14 GB a month,
with zero Igloo records. The default `IGLOO_JETSTREAM_URL` is therefore the v2 endpoint,
`wss://jetstream2.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents`, asked for
commits only (`kinds=commit`) and Igloo's collections only. Handle changes and closed accounts are
then picked up by the daily reconcile. The consumer stays off unless `IGLOO_JETSTREAM=on`; an
instance's `notifyRecord` call and the daily reconcile are enough for a deployment that leaves it
off.

**More settings.** Both servers: `IGLOO_PLC_URL`, `IGLOO_HANDLE_RESOLVER` (ask this PDS for
handles, and nothing else; for networks that are not in DNS). Instance: `IGLOO_ADMIN_DIDS`, `IGLOO_QUOTA_BYTES`
(default 10 GiB per account in many-account mode), `IGLOO_MAX_FILE_BYTES` (default 5 GiB). Main
site: `IGLOO_JETSTREAM`, `IGLOO_JETSTREAM_MAX_KBPS` (default 16), `IGLOO_RELAY_URL`,
`IGLOO_CLIENT_IP_HEADER`, and the per-owner limits listed in `appview/README.md`. Tools:
`IGLOO_TOKEN`, `IGLOO_INSTANCE`, `IGLOO_MAIN_SITE`, `IGLOO_CACHE_DIR`, `IGLOO_ALLOW_LOOPBACK`.

**Instance tool API.**

- `POST /uploads` takes at most 10,000 objects and 8 MiB per request. Multipart uploads are checked
  by size only, so clients verify hashes on read, as they always do.
- Error codes beyond those in section 5: `UploadsOff` (403), `VisibilityFixed`,
  `PublishedElsewhere`, `PublicBucket` (a private dataset on an instance whose bucket root is
  public), `MissingManifest`, `InvalidManifest`, `MissingFiles`, `WrongSize`, `SignedOut`,
  `NoSpaces`, `SpacePolicyMismatch`, `TermsNeeded`, `LicenseNeeded`, `QuotaExceeded`, `NoStorage`.
- Publishing the same manifest twice is safe and gives the same answer. Version numbers keep
  counting after an unpublish. A version's `createdAt` is its manifest's.
- `GET /versions?dataset=` (action `read` or `publish`) answers
  `{ "versions": [ <version record> ], "private": bool }`, newest first, so an owner's tools can
  read a private dataset's history with a token alone.
- `POST /metadata` (action `publish`) with `{ "dataset", "meta" }` edits title, description,
  licence, tags and README without making a new version.
- `POST /locations` (action `publish`) with `{ "dataset", "add"?: [ location ], "remove"?: [ url ] }`
  edits the dataset record's locations, which is how a mirror is announced. The instance's own
  gate location cannot be removed.
- `GET /whoami` also returns `"root": { "bucket", "prefix" }` (names only, never a key) so a tool
  publishing in place can check it is writing to the instance's bucket.
- A tool never sends `IGLOO_TOKEN` to an instance it merely discovered from a handle's public
  record: a token is only sent to the instance it was saved for, or to `IGLOO_INSTANCE`.

**Loopback.** The rule in section 9 also covers PDS addresses, redirects and signed links.

**Main site.** `versions` in a dataset answer is the newest 100. Searching with `column` and `type`
together means one column matching both. `q` may be empty when another filter is given.
Unblocking a publisher returns them to pending.

## 11. Details settled after the third build

**Rate limits.** Every public route may answer `429 { "error": "RateLimited", "message": … }` with
`retry-after` in seconds. The main site's API, `notifyRecord` and `/mcp` do, and so does the gate,
where it is the one answer besides a yes and the standard 404. The gate gives it before looking a
dataset up, or after reading was allowed, so it says nothing about what exists. The routes in
section 5 have no limit of their own. A client waits as `retry-after` says (seconds or an HTTP
date), at most 60 seconds in all and three tries; asked to wait longer, it stops and says so.

**Uploads.**

- One `POST /uploads` request may need at most 50,000 parts, besides its 10,000 objects. A part is
  64 MiB, or as much more as keeps an object within 10,000 parts. A client splits longer lists.
- An `outboard` may carry `"sha256"` beside its `blake3`. When it does the bucket checks it, as it
  does a blob. Clients send it.
- `409 KeyTaken`: the bucket already has an object of another size at a key made from this hash.
  Nothing is overwritten, and retrying doesn't help; the owner has to look at that object.
- A manifest's `key` inside `igloo/v1/` may only be the file's own blob key or below
  `igloo/v1/files/`, where the console puts large files. Anything else is `InvalidManifest`.
  Outside `igloo/v1/` any key is allowed.

**More error codes of the instance tool API.** `InvalidRequest` (400), `InvalidToken` (401),
`NotAllowed` (403: the token lacks the action or the dataset), `NotFound` (404), `NoSuchUpload`
(404), `IncompleteUpload` (400), `KeyTaken`, `NotPublished`, `NotPrivate` and `OutOfStep` (409: the
dataset's record is gone from the owner's account, so rebuild), `UnknownPerson` (400), `TooLarge`
(413: the request), `FileTooLarge` (413), `StorageFailed` and `AccountServerFailed` (502: the
bucket or the PDS), `Failed` (500). The whole list is `API_ERROR_CODES` in
`packages/lexicon/src/api.ts`. A client shows the message of a code it doesn't know.

**Locations.** `POST /locations` answers `409 NotPublished` before the first publish. A private
dataset can't have an `https` location (`409 PublicBucket`). A loopback location is refused unless
the instance itself runs on one. Removing the instance's own location is `InvalidRequest`.

**Settings.** Instance: `IGLOO_CLIENT_IP_HEADER` as on the main site (both default to `x-real-ip`
on Railway), and `IGLOO_TRUSTED_ORIGINS`, origins separated by commas that the instance may ask
although they are not public. Without a named header, callers behind a proxy share one larger
allowance. Main site: `IGLOO_ALLOW_LOOPBACK=1`, for development.
`IGLOO_LINK_SECONDS` is at most 3600.

**What a server fetches.** An address that came from a record, a handle or a DID document is asked
only over https and only when it is public, redirects are not followed, and an answer is at most
12 MiB and 60 seconds. The operator's own settings (`IGLOO_PLC_URL`, `IGLOO_HANDLE_RESOLVER`,
`IGLOO_RELAY_URL`, `IGLOO_TRUSTED_ORIGINS`) are exempt from the address rule.

**Main site.** Of an account no admin has approved it indexes at most 10 datasets and 20 versions
of each, and it keeps at most 2,000 such accounts. A request body is at most 64 KiB, JSON or a form.

**READMEs.** Shown as Markdown without raw HTML. An image becomes a link to it. Links are `http`,
`https`, `mailto` or within the page; a relative one is dropped unless the page can resolve it.
A README over 50,000 bytes, or one that takes too long to parse, is shown as plain text.

[plan]: https://claude.ai/artifact/D4s5ruQxbE9MLnu56pnwYc

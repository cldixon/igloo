# The console API

Everything under `/api`: what the owner's pages use. Tools use the [tool API](../../docs/spec/format.md) (`/igloo/v1`, section 5) and readers use the [gate](../src/gate/README.md), which the public pages here also use.

The TypeScript types named below are in [`src/shared/types.ts`](../src/shared/types.ts); pages import them from `@igloo/shared`.

## To do: the pages

The pages in `instance/web/` are the bare minimum: a public list, a public dataset page without README or queries, and sign-in, claiming and a list of names under `/admin`. The earlier version's pages are in git history (`git show 5d5e29e:instance/web/src/routes/admin/...`), written for routes that are gone. To build:

- [ ] **Public dataset page** (`/d/<slug>`): README (`dataset.readme`, Markdown inside the record; render it with `renderMarkdown`, which escapes HTML), schema per file, older versions, the pinned name with a copy button, DuckDB queries on `/igloo/v1/files/...` URLs. In multi mode slugs aren't unique, so the page takes `?owner=<did>`.
- [ ] **Dataset page in the console**: details, versions, visibility, unpublish, delete.
- [ ] **New version**: start a draft, upload with progress (single PUT and parts, below), show `processing` and poll, add files from the bucket, rename, remove.
- [ ] **Measuring CSV and JSON** with DuckDB in the browser (`measureFile` in `@igloo/query`), through a draft file's link.
- [ ] **First publish**: choose public or private, with a warning that it is fixed while published; `note` for each version.
- [ ] **Members** of a private dataset, with what `limits` says about people who were removed.
- [ ] **Tokens**: create (show `secret` once), list, revoke.
- [ ] **Settings**: name and description, storage, `warnings`, self-test, rebuild, update notice.
- [ ] **Gate log**.
- [ ] **AI drafts**, only when `status.account.ai`.
- [ ] **Multi mode**: hide uploading and publishing when `status.account.uploads` is false; show `GET /api/terms` and accept it when `termsNeeded`; quota; accounts, for admins.
- [ ] `ServerSignature` in `@igloo/ui` always says "Port 443".

## Conventions

- JSON in and out. A value that isn't there is left out, never `null`. Unknown fields in a request are ignored.
- Signing in sets an `HttpOnly` cookie. Requests other than `GET` must have an `Origin` header equal to `IGLOO_PUBLIC_URL`, or they get `403 CrossOrigin`; browsers send it by themselves.
- A failure is an HTTP error with `{ "error": "<code>", "message": "<a sentence to show>" }` (`ErrorBody`), sometimes with more fields. Codes can be added; show `message` for one you don't know.
- `:slug` is a dataset of the signed-in account. Anyone else's is `404 NotFound`.
- Request bodies are at most 8 MiB.

Errors any signed-in route can give:

| Status and code                                | When                                                                                   |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| `400 InvalidRequest`                           | A field is missing or wrong; `message` says which                                      |
| `401 SignedOut`                                | No session, or the account was hidden. Go to sign-in                                   |
| `403 CrossOrigin`                              | See above                                                                              |
| `403 UploadsOff`                               | Multi mode with uploads off. Every route marked **U** gives it, unless you're an admin |
| `404 NotFound`                                 | No such dataset, version, file, token, account or route                                |
| `409 ReadOnly`                                 | The bucket key can't write. Every route marked **W** gives it                          |
| `409 SignedOut`                                | The session is fine, but the instance lost its access to your account. Sign in again   |
| `413 TooLarge`                                 | The body is over 8 MiB                                                                 |
| `500 Failed`                                   | A bug; details are in the server's log                                                 |
| `502 StorageFailed`, `502 AccountServerFailed` | The bucket, or the account's PDS, failed or couldn't be reached                        |

## For anyone

### `GET /api/status` → `Status`

The first thing every page asks.

```json
{
  "software": "0.2.0",
  "url": "https://data.example.com",
  "mode": "single",
  "claimed": true,
  "uploads": true,
  "name": "Maya's data",
  "description": "River measurements",
  "owner": { "did": "did:plc:…", "handle": "maya.example.com" },
  "mainSite": "https://igloo.cldixon.dev",
  "account": {
    "did": "did:plc:…",
    "handle": "maya.example.com",
    "admin": true,
    "uploads": true,
    "readOnly": false,
    "ai": false,
    "termsNeeded": false
  }
}
```

- `claimed: false`: single mode without an owner yet. Ask for the setup code with the handle.
- `owner`, `name`, `description`: single mode, once claimed.
- `account`: the signed-in account; absent when signed out. `uploads: false` means every **U** route refuses.

### `GET /api/public/datasets` → `{ "datasets": PublicDataset[] }`

Published public datasets, at most 1,000, the latest change first.

```json
{
  "datasets": [
    {
      "owner": { "did": "did:plc:…", "handle": "maya.example.com" },
      "dataset": {
        "$type": "dev.cldixon.igloo.dataset",
        "name": "rivers",
        "title": "Rivers",
        "…": "…"
      },
      "version": { "$type": "dev.cldixon.igloo.version", "version": 2, "…": "…" }
    }
  ]
}
```

One dataset's records are at `GET /igloo/v1/datasets/<did>/<slug>`, its files at `GET /igloo/v1/manifests/<did>/<slug>/latest`, and each file at `GET /igloo/v1/files/<did>/<slug>/<latest|number>/<path>`.

### `GET /api/terms` → `Terms`

`{ "version": "2026-12-draft-1", "title": "Before you publish here", "text": "…", "draft": true }`

What to accept before the first publish on a shared instance (multi mode). `text` is plain text, paragraphs separated by blank lines. While `draft` is true no lawyer has read it, so say so beside it.

### `POST /api/auth/login` `{ handle, setupCode? }` → `{ "url": "https://…" }`

Send the browser to `url`. `handle` may be a handle or a DID, never an address. `setupCode` is needed only while `claimed` is false. Errors: `403 WrongSetupCode`; `429 TooManyAttempts` (ten wrong codes, or twenty sign-ins started, from one address in ten minutes); `400 SignInFailed`.

The answer also sets a short-lived cookie, and the sign-in finishes only in the browser that has it. Anything that drives a sign-in from outside a browser, a test for example, must send that cookie to `/oauth/callback`.

The person comes back to `/admin`, or to `/admin?error=` with:

| `error`          | Meaning                                                         |
| ---------------- | --------------------------------------------------------------- |
| `sign_in_failed` | They declined, or something went wrong                          |
| `not_owner`      | Single mode: the instance belongs to another account            |
| `unclaimed`      | They signed in without the setup code before anyone had claimed |
| `blocked`        | Multi mode: an admin hid the account                            |

Claiming also rebuilds in the background (see below), so datasets published from an earlier instance come back.

### `POST /api/auth/logout` → `{ "ok": true }`

Ends this browser's session. Publishing tokens go on working. With `?everywhere=1` it ends every session and the instance's access to the account too, so tokens can't publish until the next sign-in.

## The instance

### `GET /api/instance` → `InstanceDetail`

```json
{
  "software": "0.2.0",
  "profile": {
    "url": "https://data.example.com",
    "name": "Maya's data",
    "description": "River measurements",
    "uri": "at://did:plc:…/dev.cldixon.igloo.instance/…",
    "createdAt": "2026-12-01T09:00:00.000Z"
  },
  "storage": {
    "endpoint": "https://….r2.cloudflarestorage.com",
    "region": "auto",
    "bucket": "maya-data",
    "prefix": "igloo",
    "publicUrl": "https://files.example.com",
    "readOnly": false
  },
  "linkSeconds": 300,
  "limits": { "quotaBytes": 10737418240, "usedBytes": 1048576, "maxFileBytes": 5368709120 },
  "warnings": [{ "code": "s3-egress", "message": "Your files are on Amazon S3, which charges…" }],
  "rebuild": { "startedAt": "…", "finishedAt": "…", "datasets": [], "skipped": [] }
}
```

- `storage.endpoint` is absent for AWS itself; `prefix` and `publicUrl` when not set.
- `limits`: multi mode, for accounts that aren't admins.
- `warnings[].code`: `s3-egress`, `public-bucket`, `no-spaces`, `signed-out`, `no-instance-record`, `stale-locations`. Saving the profile fixes the last two.
- `rebuild`: the last one since the server started; without `finishedAt` it is running.

This asks the account's PDS a few things, so it can take a second or two.

### `PUT /api/instance` `{ name?, description? }` → `{ "profile": InstanceProfile }` **U**

Name up to 100 characters, description up to 1,000. A missing field is left alone; an empty name keeps the present one, an empty description is removed. Rewrites the instance record in the owner's account, and updates dataset records that point to an old address.

### `POST /api/instance/self-test` → `SelfTestResult` **U**

Writes, reads and deletes a small test object, checks that links work and unsigned reads don't, that pages on this address may upload to the bucket (CORS), that the gate refuses a stranger, and that `IGLOO_PUBLIC_URL` leads here. Takes up to about ten seconds.

```json
{
  "ok": false,
  "checks": [
    { "name": "put", "status": "pass" },
    { "name": "browser-uploads", "status": "fail", "detail": "…" }
  ]
}
```

`status` is `pass`, `fail` or `skip`; `detail` is a sentence to show. Names: `put`, `write-refused` (read-only buckets), `head`, `ranged-get`, `signed-get`, `signature-covers-key`, `unsigned-get-refused`, `delete`, `browser-uploads`, `gate-refuses-strangers`, `public-address`.

### `GET /api/instance/update` → `UpdateCheck`

`{ "current": "0.2.0", "latest": { "version": "0.3.0", "url": "https://github.com/…" }, "updateAvailable": true }`. Without `latest` when GitHub couldn't be asked or there is no release. Asked at most every six hours.

### `POST /api/instance/rebuild` → `RebuildResult` **U**

Fill the database again from the account's records and the bucket's manifests. Drafts, tokens and the gate log can't come back. Safe at any time. Waits until it is done; asking while one runs waits for that one.

```json
{
  "startedAt": "2026-12-01T09:00:00.000Z",
  "finishedAt": "2026-12-01T09:00:04.000Z",
  "datasets": [{ "slug": "rivers", "private": false, "versions": 3 }],
  "skipped": [{ "name": "lakes", "reason": "…" }]
}
```

`error` is there when it stopped early.

### `GET /api/gate-log?dataset=&cursor=&limit=` → `{ "entries": GateLogEntry[], "cursor"? }`

Who asked for what, newest first: 100 entries unless `limit` (up to 500) says otherwise. Pass `cursor` back for the next page. For each account the last 10,000 with a known reader are kept, and the last 10,000 without one, so strangers' noise can't push out who read what.

```json
{
  "entries": [
    {
      "at": "…",
      "dataset": "secrets",
      "action": "links",
      "reader": "did:plc:…",
      "version": 1,
      "files": 3,
      "allowed": true
    },
    { "at": "…", "dataset": "secrets", "action": "links", "allowed": false, "reason": "NoToken" }
  ],
  "cursor": "1234"
}
```

`action` is `links`, `file`, `manifest` or `dataset`. `reader` is known only for private datasets, once their permission was checked.

### `POST /api/account/terms` `{ "accept": true, "version": "…" }` → `{ "acceptedAt": "…", "version": "…" }`

Multi mode: needed before the first publish, and again when the terms change; `status.account.termsNeeded` says when. `version` is the one from `GET /api/terms` that was on the screen. If the terms changed since, `409 TermsChanged`: show them again.

## Datasets

### `Dataset`

```json
{
  "slug": "rivers",
  "private": false,
  "state": "published",
  "title": "Rivers",
  "description": "…",
  "license": "CC0-1.0",
  "tags": ["water"],
  "readme": "# Rivers\n…",
  "createdAt": "…",
  "updatedAt": "…",
  "latest": {
    "version": 2,
    "manifest": { "sha256": "…", "size": 812 },
    "uri": "at://…",
    "pinned": "did:plc:…/rivers@sha256:…",
    "record": { "$type": "dev.cldixon.igloo.version", "…": "…" }
  },
  "locations": [
    { "type": "gate", "url": "https://data.example.com", "own": true },
    { "type": "https", "url": "https://mirror.example.org/rivers", "own": false }
  ],
  "draft": { "files": 3, "bytes": 1048576, "pending": 1, "failed": 0 }
}
```

- `state`: `draft` (never published), `published`, or `unpublished` (its records were deleted, its files kept).
- `draft`: the next version being prepared, if there is one. `pending` counts files that are `uploading` or `processing`.
- `locations`: only while published. Where the record says the files are, best first. `own` ones are this instance.
- `tags` is always there, perhaps empty.

`DatasetDetail` is what most routes answer: `{ "dataset": Dataset, "draft"?: { "createdAt", "files": DraftFile[] }, "versions": Version[] }`, versions newest first and each like `latest` above.

### `GET /api/datasets` → `{ "datasets": Dataset[] }`

### `POST /api/datasets` `{ slug, private?, title?, description?, license?, tags?, readme? }` → `201 DatasetDetail` **U**

Makes the dataset here, with an empty draft. Nothing leaves the instance before publishing. `private` defaults to false. Errors: `409 NameTaken`; `409 PublicBucket` (private, but `IGLOO_S3_PUBLIC_URL` is set).

Limits: title 200 characters, description 3,000, licence 100, README 50,000 bytes, 20 tags of lowercase words joined by dashes.

### `GET /api/datasets/:slug` → `DatasetDetail`

### `PATCH /api/datasets/:slug` `{ title?, description?, license?, tags?, readme?, private? }` → `DatasetDetail` **U**

`null` clears a field and a missing one is left alone. If the dataset is published its record changes at once; no version is added. `private` can only change while it isn't published (`409 VisibilityFixed`). Also: `409 PublicBucket`; `409 OutOfStep` (the record is gone from the account; rebuild); in multi mode `403 TermsNeeded` and `400 LicenseNeeded`.

### `POST /api/datasets/:slug/locations` `{ "add"?: [{ type, url }], "remove"?: ["https://…"] }` → `DatasetDetail` **U**

Change where a published dataset's record says its files are, which is how a mirror is announced. `type` is `https` (a public folder with the same keys) or `gate` (another instance); `url` is an `https` address without a password, query or fragment. `remove` takes URLs. Adding what is there, or removing what isn't, does nothing. The mirror isn't checked: readers verify every file by its hash.

Errors: `400 InvalidRequest` (a bad URL, more than 16 locations, or removing one of the instance's `own`); `409 NotPublished`; `409 PublicBucket` (an `https` location for a private dataset, whose files would be open to anyone); `409 OutOfStep`; in multi mode `403 TermsNeeded` and `400 LicenseNeeded`.

### `DELETE /api/datasets/:slug` → `{ "ok": true }`

Forget a dataset that isn't published (`409 StillPublished`). Its files stay in the bucket; a private one's member list is deleted.

### `GET /api/datasets/:slug/versions/:number` → `{ "version": Version, "files": ManifestFile[] }`

`ManifestFile`: `{ path, key, size, sha256, blake3?, outboard?, format?, rows?, schema? }`, as in the format's section 2. There can be 100,000.

### `POST /api/datasets/:slug/publish` `{ private?, note? }` → `Published` **U W**

Publish the draft as the next version. `private` is the choice at the first publish; left out, it is what the dataset says. `note` (up to 1,000 characters) goes with the version.

`{ "name": "maya.example.com/rivers", "pinned": "did:plc:…/rivers@sha256:…", "version": 1, "uri": "at://…" }`

Errors: `409 NoFiles`; `409 NotReady` (files still uploading, processing or failed); `409 FileChanged` (a registered file changed in the bucket; register it again); `409 VisibilityFixed`; `409 PublicBucket`; `409 NoSpaces` (private, and the account's server has no Spaces); `409 PublishedElsewhere` (the account has this dataset from another instance, whose files aren't here); `400 MissingFiles`; `400 WrongSize`; `413 QuotaExceeded`; in multi mode `403 TermsNeeded` and `400 LicenseNeeded`.

### `POST /api/datasets/:slug/unpublish` → `DatasetDetail`

Deletes the records and keeps the files. Links stop at once, except ones already given out. Publishing again goes on counting from the last version. Error: `409 NotPublished`.

## The next version

All these are **U**, and nothing here is public until it is published.

### `DraftFile`

```json
{
  "id": "…",
  "path": "2026/flows.parquet",
  "size": 52428,
  "status": "ready",
  "sha256": "…",
  "blake3": "…",
  "format": "parquet",
  "rows": 1200,
  "schema": [{ "name": "site", "type": "VARCHAR" }]
}
```

`status` is `uploading` (waiting for the browser), `processing` (the server is hashing and measuring; poll `GET /api/datasets/:slug`), `ready`, or `failed` with a sentence in `error`. `key` is there only for files registered from the bucket.

### `POST /api/datasets/:slug/draft` `{ "from": "latest" | "empty" }` → `DatasetDetail`

Start preparing a version, with the latest version's files (the default) or none. Does nothing if there is a draft already. Adding files starts one from the latest by itself.

### `DELETE /api/datasets/:slug/draft` → `DatasetDetail`

### `POST /api/datasets/:slug/draft/uploads` `{ "files": [{ path, size, sha256? }] }` → `{ "uploads": UploadInstruction[] }` **W**

Links to send files straight to the bucket, in the order asked. At most 10,000 at a time. A file at the same path is replaced. Give `sha256` when it is cheap to compute (small files): a file the bucket already has isn't sent again.

```json
{
  "uploads": [
    {
      "file": { "id": "…", "status": "uploading", "…": "…" },
      "exists": false,
      "url": "https://…",
      "headers": {}
    },
    {
      "file": { "id": "…", "status": "uploading", "…": "…" },
      "exists": false,
      "upload": { "id": "…", "partSize": 67108864, "parts": [{ "n": 1, "url": "https://…" }] }
    },
    { "file": { "id": "…", "status": "ready", "…": "…" }, "exists": true }
  ]
}
```

- `url` (up to 64 MiB): one `PUT` of the whole file with exactly `headers`. The link works for an hour.
- `upload`: `PUT` each slice of `partSize` bytes (the last is shorter) to its part's `url`, a few at a time, and keep each answer's `ETag` header. These links work for 24 hours.
- `exists`: nothing to send, nothing to complete.

Don't add other headers, or a `content-type`: a `Blob` with a `type` makes the browser add one, so send `file.slice()` (which has none). The bucket must allow this site by CORS (`PUT` and `GET`, any header, `ETag` exposed), which the self-test checks.

Errors: `413 FileTooLarge` and `413 QuotaExceeded` in multi mode.

### `POST /api/datasets/:slug/draft/uploads/:id/complete` `{ "parts"?: [{ "n": 1, "etag": "…" }] }` → `{ "file": DraftFile }` **W**

`:id` is the file's `id`. `parts` for an upload in parts, all of them. Answers when the file is `ready` or `failed`, or after five seconds with `processing`. Asking again is fine. Errors: `400 NotUploaded` (the bucket doesn't have all of it); `400 IncompleteUpload`; `400 WrongSize`; `404 NoSuchUpload`.

`409 KeyTaken`: the bucket already has something else where this file would go, and couldn't confirm that it is the same file. Nothing is overwritten. The same error can come from `POST …/draft/uploads`, which also refuses more than 50,000 parts in one request.

### `GET /api/bucket?prefix=&cursor=` → `{ "objects": BucketObject[], "cursor"? }` **U**

What is in the bucket, to choose from: `{ key, size, lastModified? }`. Igloo's own files are left out, so a page can be short or empty and still have a `cursor`.

### `POST /api/datasets/:slug/draft/register` `{ "prefix": "daily/2026" }` or `{ "keys": ["…"] }` → `{ "files": DraftFile[] }`

Add files that are already in the bucket. They stay where they are. With `prefix`, everything in that folder, named by its path inside it; with `keys`, those objects, named by their whole key (rename them with `PATCH`). They are hashed first, so big ones come back as `processing`. Works on read-only buckets, but publishing from the console doesn't: it has to write the manifest.

### `PATCH /api/datasets/:slug/draft/files/:id` `{ path?, profile? }` → `{ "file": DraftFile }`

Rename a file, or keep what the browser measured: `profile` is `{ format?, rows?, schema?: [{ name, type }] }` with DuckDB types, and replaces the rows and schema that were there. Parquet files are measured by the server (`409 AlreadyMeasured`). Also `409 PathTaken`; `409 NotReady`.

### `DELETE /api/datasets/:slug/draft/files/:id` → `{ "ok": true }`

### `GET /api/datasets/:slug/draft/files/:id/link` → `{ "url": "https://…", "expiresAt": "…" }`

A link to read a `ready` file, for measuring or a preview. Works with `Range`.

### `POST /api/datasets/:slug/ai-draft` → `{ "draft": { "description": "…", "tags": ["…"], "readme": "…" } }`

A suggestion made from file names, sizes and schemas, for the draft's files or else the latest version's. The names, columns and descriptions are sent to Anthropic; the files' contents aren't. Nothing is saved: put it in the form for the owner to edit. Show it only when `status.account.ai`; otherwise `404 NoDrafts`. Also `502 DraftFailed`.

## Who can read a private dataset

### `GET /api/datasets/:slug/members` → `{ "members": Member[], "limits": { "linkSeconds", "recordSeconds" } }`

`Member` is `{ did, handle? }`. The owner isn't in the list. Errors: `409 NotPrivate`; `409 NotPublished` (a private dataset has members from its first publish on).

### `POST /api/datasets/:slug/members` `{ "add"?: [], "remove"?: [] }` → the same

Handles or DIDs, up to 1,000 each. Everyone is looked up first, so a typo (`400 UnknownPerson`) changes nothing. Someone removed gets no new links from that moment; links they have work for up to `linkSeconds`, and the dataset's records for up to `recordSeconds`. What they downloaded is theirs.

## Publishing tokens

### `GET /api/tokens` → `{ "tokens": Token[] }`

`{ id, name, prefix, datasets, actions, createdAt, expiresAt?, lastUsedAt? }`

### `POST /api/tokens` `{ name, datasets, actions, expiresAt? }` → `201 { "secret": "igloo_pat_…", "token": Token }`

`datasets`: slugs, which needn't exist yet, or `["*"]`. `actions`: any of `publish`, `share` (members) and `read` (list). `secret` is shown this once; only its hash is kept.

### `DELETE /api/tokens/:id` → `{ "ok": true }`

It stops working at once.

## Accounts, for admins

Multi mode, for `IGLOO_ADMIN_DIDS`; anyone else gets `403 NotAllowed`.

### `GET /api/admin/accounts` → `{ "accounts": Account[] }`

`{ did, handle?, createdAt, hidden, admin, datasets, usedBytes }`, newest first, at most 1,000.

### `PATCH /api/admin/accounts/:did` `{ "hidden": true }` → `{ "account": Account }`

A hidden account can't sign in, its tokens don't work and nothing of it is served or listed. `false` brings it all back. `409 Yourself` for your own.

### `DELETE /api/admin/accounts/:did/files` → `{ "deleted": 12, "account": Account }`

Deletes everything the account stored here, its datasets and tokens in this database, and hides it. This can't be undone. The records in the person's own account stay: they aren't this instance's to change. `409 IsAdmin` for admins.

## Not under `/api`

`GET /healthz` → `{ "ok": true }`. `GET /oauth/client-metadata.json`, `GET /oauth/jwks.json` and `GET /oauth/callback` are for the account's server.

## What pages may load

The server sends a Content-Security-Policy with every page. Scripts come only from the console itself, and from `cdn.jsdelivr.net` for DuckDB; the one inline script allowed is SvelteKit's own start-up script, by its hash. Images come from the console, `data:` and `cdn.bsky.app`. Requests may go to any `https:` address, because signed links point to the owner's bucket. A page that needs anything else needs a change to `contentSecurityPolicy` in `instance/src/static.ts`.

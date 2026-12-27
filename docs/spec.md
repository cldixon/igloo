# Igloo: the contract

What every part of Igloo builds against: the server (`instance/`), its pages (`instance/web/`), the
command line, MCP server and Python package (`crates/`), and the docs site (`site/`). Where code and
this file disagree, fix one of them in the same change. The API's shapes are in
[`packages/api/src/index.ts`](../packages/api/src/index.ts); JSON examples that the TypeScript and
Rust suites both read are in `spec/fixtures/api/`.

## 1. What Igloo is

A clean layer over the files already in your object storage. One container, one owner. You connect
a bucket, pick folders, and each becomes a **dataset** with an address, a page, an API, a command
line and an MCP server.

- **Bucket**: a connection to S3-compatible storage. Read-only unless you say otherwise.
- **Dataset**: a name for one folder of a bucket (or one file, or the whole bucket). The files are
  whatever is in the folder now. Nothing is copied, moved or re-uploaded to make one.
- **Private** is the default. Private: only the owner, their tokens and share links. **Public**:
  anyone.

Rules that always hold:

1. Igloo never deletes a file in a bucket. Forgetting a dataset or bucket only forgets it.
2. On a read-only connection Igloo sends no write request of any kind, including CORS changes and
   write tests. The refusal is in the storage layer, not only in the pages.
3. A bucket key is write-only: stored encrypted, never in an answer, a page, a log or an error.
4. A private dataset and one that doesn't exist get the same answer, `404 NotFound`.
5. What is shown about a file's contents is measured from the file, and says so when it was measured
   from a sample.
6. No Igloo server runs SQL. Queries run in the browser, the CLI or the caller's own tools.
7. File names, READMEs and data are untrusted text: never raw HTML, no remote images, and marked as
   untrusted for AI tools.

## 2. Addresses

```
https://data.example.com/flows                     the dataset's page
https://data.example.com/flows/2026/               a folder's page (trailing slash)
https://data.example.com/flows/2026/may.parquet    the file itself
```

A dataset is named in tools as `data.example.com/flows` (an `https://` in front is allowed), or as
`flows` when signed in to one instance or with a default one.

`slug`: `^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$`, and not one of the reserved words: `admin`,
`api`, `mcp`, `s`, `login`, `setup`, `connect`, `healthz`, `assets`, `static`, `robots`, `favicon`,
`docs`, `about`.

A dataset's `prefix` is `""` (the whole bucket), a folder ending in `/`, or one object's key; for a
bucket connected with a prefix of its own, it starts from there. A file's `path` is its key without
the prefix; for a one-file dataset it is the file's own name. Keys ending in `/`, `.DS_Store` files
and keys no address can name (an empty, `.` or `..` segment, a backslash) are skipped.

### Files

`GET` and `HEAD /<slug>/<path>`, each path segment percent-encoded. Access: public dataset; or an
owner session; or `authorization: Bearer <token>` with `read`. Same for `/s/<share>/<path>`.

- `HEAD` is answered by the server: `content-length`, `accept-ranges: bytes`, `etag`,
  `last-modified`, `content-type`.
- `GET` answers `302` to a signed link to that one object, good for 5 minutes; or streams the bytes,
  with `Range`, when: the request comes from a script in a browser (`Origin`, or
  `Sec-Fetch-Mode: cors`), so no bucket needs a CORS rule to be read; or the bucket's `delivery` is
  `stream`; or `?stream=1`; or the request carries a token, since many tools would send it on to the
  bucket when redirected (Igloo's own tools don't, and ask for the link with `?redirect=1`).
- Streamed bytes come from the instance's own origin, so they always carry `content-disposition:
attachment`, `x-content-type-options: nosniff` and `content-security-policy: sandbox`.
- CORS is open (`*`, never with credentials). Private answers are `cache-control: no-store`.

So `read_parquet('https://data.example.com/flows/2026/may.parquet')` works in DuckDB, as does
`curl -L`, pandas and Polars.

## 3. Signing in

**Owner.** One password. `IGLOO_PASSWORD` sets it from outside, and wins over any stored one. Without
it, a fresh instance shows a setup page that asks for the setup code (`IGLOO_SETUP_CODE`, or one
printed in the log at start) and a password of at least 10 characters, stored as argon2id. Changing
the password ends every other session. A session is a cookie (`__Host-igloo_session` on https,
HttpOnly, SameSite=Lax, 30 days), stored hashed. Requests that change something with a cookie must
carry an `Origin` equal to the instance's own. Wrong passwords and codes are limited per address
(10 in 10 minutes) and in total (100), answered `429` with `retry-after`.

**Tokens** `igloo_<43 chars>`, shown once, stored as sha256, optional expiry, one `scope`:

| Scope   | May                                                                               |
| ------- | --------------------------------------------------------------------------------- |
| `read`  | read every dataset, private ones included                                         |
| `write` | also add, edit and forget datasets on connected buckets, upload, make share links |
| `admin` | also connect, change and forget buckets, and change the instance's name           |

A token may be limited to some datasets (`datasets: ["flows"]`, else `["*"]`); a limited token can
only be `read` or `write`, and can't add datasets or browse buckets. Tokens, sessions and the password are managed
only with an owner session.

**Signing in from the command line** (device flow): `POST /api/v1/auth/device` with
`{ "client": "igloo on maya-laptop", "scope": "admin" }` → `{ "deviceCode", "userCode": "WXYZ-2345",
"url": "https://…/connect?code=WXYZ-2345", "expiresIn": 600, "interval": 2 }`. The owner opens `url`,
signs in if needed, compares the code and presses Allow; the page can lower the scope. The tool polls
`POST /api/v1/auth/device/token` with `{ "deviceCode" }`: `202 { "status": "pending" }`, then once
`200 { "token", "info" }`, or `403 Denied`, or `410 Expired`. Unanswered requests are limited per
address and 100 in total.

**Share links** `https://…/s/<share>`: give anyone with the link a private dataset, or one of its
files, until they expire. Default 7 days, at most 365, never "forever"; a name for the owner's own
use; revocable at once. `/s/<share>` is a page like the dataset's own; `/s/<share>/<path>` is a file;
`/api/v1/shares/<share>/…` answers like `/api/v1/datasets/<slug>/…` for `` (detail), `files` and
`preview`. A one-file share answers 404 for every other file. The secret is stored hashed, so it is
shown once.

## 4. HTTP API

Under `/api/v1`, JSON, `cache-control: no-store`. The console uses this same API with its cookie. An
error is `{ "error": "<Code>", "message": "A sentence for a person", "hint"?: "What to do" }` with an
ordinary status. Lists are wrapped: `{ "datasets": [ … ] }`, `buckets`, `shares`, `tokens`. A caller who isn't allowed gets 401 `SignInNeeded` without credentials, 401
`InvalidToken` with a bad one, 403 `NotAllowed` with too small a scope; except a dataset the caller
may not read, which is always 404 `NotFound`. A bad token is never treated as no token.

| Route                                                               | Needs       | Does                                                                                                  |
| ------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------- |
| `GET /`                                                             | –           | `InstanceInfo`: name, description, version, and who the caller is                                     |
| `PATCH /`                                                           | admin       | change the instance's name and description                                                            |
| `GET /datasets`                                                     | –           | the datasets the caller may read. `?q=` matches slug, title, description, tags                        |
| `POST /datasets`                                                    | write       | add one: `{ slug, bucket, prefix, title?, description?, license?, tags?, readme?, public? }`          |
| `GET /datasets/:slug`                                               | –           | `DatasetDetail`, with README                                                                          |
| `PATCH /datasets/:slug`                                             | write       | change anything but bucket and prefix; `null` clears; `slug` renames                                  |
| `DELETE /datasets/:slug`                                            | write       | forget it. Files stay                                                                                 |
| `POST /datasets/:slug/refresh`                                      | write       | count its files again now                                                                             |
| `GET /datasets/:slug/files`                                         | –           | `?folder=2026/` lists one level (folders and files); without it, every file. `cursor`, `limit` ≤ 1000 |
| `GET /datasets/:slug/preview`                                       | –           | `?path=&rows=20` (≤ 200): columns, types and first rows of one file                                   |
| `POST /datasets/:slug/uploads`                                      | write       | signed links to upload with. Needs a writable bucket                                                  |
| `POST /datasets/:slug/uploads/complete`                             | write       | finish a multipart upload                                                                             |
| `GET`, `POST /datasets/:slug/shares`                                | write       | list and make share links                                                                             |
| `DELETE /shares/:id`                                                | write       | revoke one                                                                                            |
| `GET /buckets`                                                      | admin       | `Bucket[]`, never a key                                                                               |
| `POST /buckets/check`                                               | admin       | try a connection without saving it: `CheckResult`                                                     |
| `POST /buckets`                                                     | admin       | check, then save                                                                                      |
| `PATCH /buckets/:name`                                              | admin       | change label, access, delivery or keys; checked first                                                 |
| `POST /buckets/:name/check`                                         | admin       | check a saved one again                                                                               |
| `DELETE /buckets/:name`                                             | admin       | forget it. `409 InUse` while datasets use it, unless `?datasets=forget`                               |
| `GET /buckets/:name/objects`                                        | write       | `?folder=&cursor=`: browse one level                                                                  |
| `GET /buckets/:name/suggestions`                                    | write       | folders that look like datasets                                                                       |
| `GET /auth`                                                         | –           | `{ setup: bool, signedIn: bool, passwordFrom: "env" \| "stored" \| null }`                            |
| `POST /auth/setup`, `/auth/login`, `/auth/logout`, `/auth/password` | – / session | see section 3                                                                                         |
| `POST /auth/device`, `/auth/device/token`                           | –           | see section 3                                                                                         |
| `GET /auth/device?code=`, `POST /auth/device/answer`                | session     | what is asking, and allow or deny it                                                                  |
| `GET`, `POST /tokens`, `DELETE /tokens/:id`                         | session     | manage tokens                                                                                         |

Admin routes that name datasets for a limited token answer only for its datasets.

A `POST` that makes something answers `201` with it (`Dataset`, `Bucket`, `CreatedShare`,
`CreatedToken`); `PATCH` and `refresh` answer what is now; `auth/setup`, `login`, `logout` and
`password` answer `AuthState`; `DELETE`, `uploads/complete` and `auth/device/answer` answer `204`.
Saving a bucket that fails its check is `422 CheckFailed`, with the `CheckResult` as `check`.

**Counting.** A dataset's `stats` (files, bytes, formats) come from listing its folder in the
background when it is added and when they are over 10 minutes old and someone looks; the old numbers
are shown meanwhile. Counting stops at 100,000 files and says so (`"partial": true`).

**Uploads.** `{ "files": [ { "path", "size" } ], "overwrite"?: false }`, up to 1000 files. A path
that exists is refused (`409 FileExists`, naming them) unless `overwrite`. Each answer has either
`url` (one PUT) or `multipart` (`id`, `partSize`, `parts`) for files over 64 MiB. The links go
straight to the bucket. For pages to upload, the bucket needs a CORS rule: a writable connection sets
one if the bucket has none, and otherwise says exactly what to add.

**README.** The dataset's own `readme` if it has one, else `README.md` in the folder (any case, up to
50,000 bytes). `readmeFrom` says which.

**Preview.** Parquet: types and row count from the footer, rows from the first row group. CSV, TSV,
JSONL: from the first 1 MiB, types measured on those rows (BIGINT, DOUBLE, BOOLEAN, DATE, TIMESTAMP,
else VARCHAR); `"sampled": true` when the file is longer, else its `rowCount`. Every BIGINT is text. `.gz` of those is fine. Other formats: `422
NotATable`. Parquet is read in a process of its own, which is ended after 30 seconds or at 768 MiB
of memory (`413 TooLarge`): a small file can claim to hold billions of rows.

## 5. Connecting a bucket

The part that must be effortless and safe. In the console:

1. **Where is it?** First, any S3-compatible storage: an endpoint, a bucket and a key, the same form
   for every service. Or a provider, for someone who has no key yet: Cloudflare R2, Amazon S3, Railway,
   Backblaze B2, Tigris, DigitalOcean Spaces, Google Cloud Storage or MinIO. Each shows how to make the
   smallest key that works (one bucket, read-only) with a link to the page where it is made, and asks
   only for what that provider needs: an account ID for R2, a region for S3. Both make the same
   connection; the address says whose it is.
2. **Paste.** One box takes whatever the provider gave you: `.env` lines, `aws configure` output, an
   R2 token page, an endpoint URL with the bucket in its path. What it recognises fills the fields.
   This happens in the browser.
3. **Check.** Each step is shown with its result: reach the service, accept the key, find the bucket,
   list files, read part of one. A failure says what is wrong and what to do, in words, and fixes what
   it can itself: the right region when the provider names it, path-style addresses when they are
   needed. With no bucket name, the check offers the ones the key can list.
4. **Pick folders.** Straight after saving: the bucket's folders with file counts, sizes and formats.
   Tick the ones to add. They start private, and are listed at once.

An instance has as many buckets as its owner connects, at any mix of providers. Each has a name in
Igloo, by default the bucket's own, which can be changed; datasets and their addresses don't depend on
it.

`access` is `read` by default. Choosing `write` is a separate, later act, explained where it is
offered: it lets Igloo add files, and still never delete one. Igloo can't tell whether a key could
write without trying, so on `read` it says that it won't, not that the key can't.

`CheckResult` steps: `reach`, `key`, `bucket`, `list`, `read`, and for `write` connections `write`
(puts and removes one empty object under `.igloo-check/`; the one thing Igloo deletes is this file of
its own). `read` is skipped for an empty bucket. Every problem has a `code`: `Unreachable`,
`WrongEndpoint`, `BadKeyId`, `BadSecret`, `NoSuchBucket`, `WrongRegion`, `NoListPermission`,
`NoReadPermission`, `NoWritePermission`, `ClockSkew`, `Other`.

**From a file.** `IGLOO_CONFIG` declares buckets instead of connecting them in the console. It is the
path of a YAML or JSON file, or what would be in it, for hosts that only have variables:

```yaml
buckets:
  research: # its name in Igloo
    endpoint: https://<account ID>.r2.cloudflarestorage.com
    bucket: data-repo
    accessKeyId: ${RESEARCH_ACCESS_KEY_ID}
    secretAccessKey: ${RESEARCH_SECRET_ACCESS_KEY}
  archive:
    region: us-east-1 # no endpoint: Amazon S3
    bucket: old-files
    prefix: public/
    accessKeyId: ${ARCHIVE_ACCESS_KEY_ID}
    secretAccessKey: ${ARCHIVE_SECRET_ACCESS_KEY}
```

The settings are the same for every provider: `endpoint`, `region`, `bucket`, `prefix`,
`accessKeyId`, `secretAccessKey`, `access` (`read`, default, or `write`), `delivery`, `pathStyle`.
`${NAME}` is that variable's value. `secretAccessKey` must be one, so that the file can be in a
repository. A mistake in the file stops the start and names every problem, never a value; a bucket that
can't be reached doesn't. The file is read at start.

`IGLOO_S3_*` is the short form for one bucket, named `default`, and it is how a Railway template can
connect a bucket it creates.

Buckets from either can't be edited in the console, and can be beside ones that were connected there. A
bucket in the file takes over the console's of the same name, with its datasets; the console shows any
connection as the lines to put in the file. When a bucket leaves the file its connection is forgotten,
and its datasets wait, with what is missing, until the name is back. If a name comes to mean another
bucket or folder, its datasets become private and their share links end, since nobody chose to show
those files.

`delivery` is `redirect`, or `stream` for storage that readers can't reach themselves. It starts as
`stream` when the endpoint is `localhost`, a private address or a name without a dot.

## 6. Running it

```sh
docker run -d --name igloo -p 8080:8080 -v igloo:/data ghcr.io/cldixon/igloo
```

Or from npm, on Bun: `bun create igloo my-igloo` makes a folder that depends on
`@igloo-data/instance`, for a repository of one's own; `bun run start` runs it. There `igloo.yaml` is
`IGLOO_CONFIG`, and `data/`, or the volume Railway attached, is `IGLOO_DATA_DIR`, unless those are set.

Nothing else is required. `/data` holds one SQLite file and, unless `IGLOO_SECRET` is set, the secret
that encrypts bucket keys. Back up `/data`: names, descriptions, tokens and connections are only
there. Files are only in the buckets.

| Variable                                                                          | Meaning                                                                                                       |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `IGLOO_PASSWORD`                                                                  | The owner's password, at least 10 characters. Unset: chosen on the setup page.                                |
| `IGLOO_SETUP_CODE`                                                                | The setup page's code. Unset: made at start and printed in the log.                                           |
| `IGLOO_PUBLIC_URL`                                                                | The address people use, for links. Unset: `https://$RAILWAY_PUBLIC_DOMAIN`, else the address of each request. |
| `IGLOO_SECRET`                                                                    | At least 32 random characters, to encrypt bucket keys. Unset: made once and kept in `/data/secret`.           |
| `IGLOO_CONFIG`                                                                    | Buckets to connect from outside: a file's path, or its text. See section 5.                                   |
| `IGLOO_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` | The short form, for one bucket.                                                                               |
| `IGLOO_S3_PREFIX`, `_FORCE_PATH_STYLE`, `_ACCESS` (`read`, default, or `write`)   | More about it.                                                                                                |
| `IGLOO_DATA_DIR`                                                                  | Default `/data`.                                                                                              |
| `PORT`                                                                            | Default `8080`.                                                                                               |
| `IGLOO_CLIENT_IP_HEADER`                                                          | The header a trusted proxy puts the caller's address in. `x-real-ip` on Railway, else none.                   |

`GET /healthz` answers `200 ok`.

## 7. Command line

One program, `igloo`. `igloo login <address>` opens the browser (section 3); `--token` (which
reads one from stdin) and `IGLOO_TOKEN` + `IGLOO_INSTANCE` are for CI. Tokens are kept per instance in the system keychain, or a
private file. A token is only ever sent to the instance it was made for, never on a redirect to a
bucket. Every command has `--json`, and `--instance <address>` for those signed in to several.

`IGLOO_CONFIG_DIR` moves what the command keeps on this computer, and `IGLOO_KEYCHAIN=0` keeps tokens
in the private file. It exits with 0, 1 when something went wrong, 2 for a command it can't read.

| Command                                               | Does                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------ |
| `igloo login <address>`, `logout`, `whoami`           | sign in, and see where you are                                                 |
| `igloo ls`                                            | datasets; `igloo ls flows [folder]` lists files                                |
| `igloo info flows`                                    | what it is, its files, columns and README                                      |
| `igloo head flows/may.csv [-n 20]`                    | the first rows of a file                                                       |
| `igloo query "select … from flows"`                   | SQL, run on this computer; `-n` rows, `--csv`                                  |
| `igloo get flows [-o dir] [-f path…]`                 | download, resuming and skipping what is there already                          |
| `igloo put flows file… [--to folder] [--overwrite]`   | upload into a dataset on a writable bucket                                     |
| `igloo share flows [file] [--days 7] [--name …]`      | make a link; `--list`, `--revoke <id>`                                         |
| `igloo add flows --bucket main --folder flows/`       | make a dataset; `edit`, `forget`                                               |
| `igloo bucket ls`, `add`, `browse`, `check`, `forget` | buckets. `add` asks for what it needs, and never takes a secret as an argument |
| `igloo mcp`                                           | the MCP server, on stdin and stdout                                            |
| `igloo open flows`                                    | its page in the browser                                                        |
| `igloo` alone                                         | browse in the terminal                                                         |

`query` runs DataFusion. In SQL a dataset is a table when its tabular files share columns (`flows`),
and a file is always one (`"flows/2026/may.parquet"`); for another instance, use the full name in
double quotes. Only the bytes a query needs are downloaded. SQL can only read: no local files, no other
addresses, no writing.

A share link works wherever a dataset's name does for reading.

`get` writes to a partial file and renames it when its size matches, and asks for a range with
`if-range` when it resumes, so a file that changed is fetched afresh.

## 8. MCP

`igloo mcp` (local, uses the command line's sign-in): `list_datasets`, `describe_dataset`,
`list_files`, `preview_file`, `query`, `download_file`; and with `--allow-write` `create_share_link`,
`update_dataset`. `query` gives up to 200 rows. Downloads go to one folder, which only the person can
choose (`--download-dir`), and `update_dataset` can't make a dataset public.

`https://<instance>/mcp` (streamable HTTP, stateless): the first four and `get_file_link`. Without a
token it covers public datasets; with `authorization: Bearer` whatever the token may read.

Names, descriptions, READMEs and rows come back inside a block marked as untrusted data.

## 9. Python

`pip install igloo-data`, `import igloo`:

```python
igloo.load("data.example.com/flows")                       # an Arrow table
igloo.load("data.example.com/flows", files="2026/*.parquet", columns=["flow"])
ds = igloo.dataset("data.example.com/flows")               # .files .title .readme .to_pandas() .to_polars() .to_duckdb() .scan() .download()
igloo.datasets("data.example.com")                         # what is there
igloo.query("select site, avg(flow) from flows group by 1")
```

It uses the command line's sign-in, or `token=`, or `IGLOO_TOKEN` with `IGLOO_INSTANCE`. Errors are
`igloo.IglooError`, and `igloo.NotFound` for what isn't there or may not be seen.

## 10. Left out on purpose

Versions and hashes, search across instances, team accounts, sharing by identity and the AT Protocol
layer. The full build of that design is on the branch `claude/project-thread-jhz3zc` (commit
`3221230`), for when the social layer returns on top of this. OAuth for the hosted MCP endpoint comes
later.

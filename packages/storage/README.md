# @igloo/storage

S3 storage for the instance, built around owners and connections. A **connection** is one owner's
bucket, or a folder in one. Every file operation goes through a connection, and every lookup names
an owner; there is no global bucket.

```ts
import { fromEnv, selfTest } from "@igloo/storage";

const storage = fromEnv(process.env, ownerDid); // IGLOO_S3_* settings, one owner
const store = await storage.forOwner(ownerDid); // ObjectStore, or null for anyone else

await store.put("igloo/v1/manifests/….json", bytes);
const url = await store.signGet(key, { expiresIn: 300 });
const { body } = await store.get(key, { range: { offset: 0, length: 1024 } });
```

## Interfaces

| Interface            | What it is for                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Connection`         | Where the files are and whose they are. No credentials in it.                                                                                       |
| `ConnectionResolver` | `forOwner(did)` and `get(connectionId)`. `staticConnections([...])` is a fixed list.                                                                |
| `CredentialSource`   | Finds the credential for a connection: `staticCredentials`, `defaultCredentials` (AWS roles). `EncryptedCredentialStore` is an interface for later. |
| `Storage`            | Joins the two. `createStorage(connections, credentials)`, or `fromEnv` for a single owner.                                                          |
| `ObjectReader`       | `head`, `exists`, `get`, `signGet`. **Give the gate `storage.readers`**, which yields only these.                                                   |
| `ObjectStore`        | Reader plus `put`, `delete`, `copy`, `signPut` and multipart.                                                                                       |
| `ObjectLister`       | `list`, for the owner's console only: `storage.listerForOwner(did)`.                                                                                |

- **Keys** are relative to the connection's root and follow the manifest's path rules. Absolute keys,
  empty, `.` or `..` segments, backslashes and control characters throw `InvalidKeyError`.
- **Errors** are `StorageError`s with a `code`: `NotFoundError`, `AccessDeniedError`,
  `ReadOnlyError`, `InvalidKeyError`. They never carry credentials or signatures.
- **`signPut`** returns `{ url, headers }`. The size is always enforced. With `sha256` the bucket also
  checks the content, but only because the uploader has to send the returned header; pass it on.
- **Limits**: `put` and `copy` take at most 5 GB (S3's limit for one request). Parts are at least
  5 MiB, except the last.
- **`selfTest(store)`** writes, reads and deletes a file, reads part of one and checks that strangers
  are refused. On a read-only connection, name an `existingKey` for it to read.

It uses the AWS SDK v3, because it has presigning, multipart and the default credential chain (roles)
in one maintained library. Bun's built-in S3 client and `aws4fetch` lack the credential chain.

## Providers

- **Cloudflare R2**: endpoint `https://<account id>.r2.cloudflarestorage.com`, region `auto`. Public
  access is a separate URL (`IGLOO_S3_PUBLIC_URL`). No egress fees.
- **Railway buckets**: always private, so never set `IGLOO_S3_PUBLIC_URL`. Addresses put the bucket in
  the host name, the default here; leave `IGLOO_S3_FORCE_PATH_STYLE` unset.
- **Amazon S3**: leave the endpoint unset and set the region. With no key, the AWS default chain is
  used, so a role works. Links signed by a role stop when its session does, even if they were meant to
  last longer. Without `s3:ListBucket`, S3 answers 403 instead of 404 for missing objects, so `exists`
  throws `AccessDeniedError`; grant it. Egress is billed for every download.
- **MinIO, versitygw and other self-hosted servers**: usually need `IGLOO_S3_FORCE_PATH_STYLE=1`.

Browsers that upload to, or read parts of files from, signed links also need a CORS rule on the
bucket. This package does not set one.

## Tests

The tests run against [versitygw](https://github.com/versity/versitygw), a real S3 server, with two
owners who have a bucket and an access key each. It needs Go 1.26 or later, but not Docker:

```sh
go install github.com/versity/versitygw/cmd/versitygw@latest
bun test packages/storage
```

It is found on `PATH`, in `$GOBIN` or in `~/go/bin`, or through `VERSITYGW=/path/to/versitygw`.
Without it the tests fail and say so.

Other packages can use the same server:

```ts
import { startS3Server } from "@igloo/storage/testing";

const server = await startS3Server();
const alice = await server.createBucket("did:plc:…"); // { store, storage, env, credentials, … }
await server.stop();
```

`alice.env` holds the `IGLOO_S3_*` settings, ready for a server process.

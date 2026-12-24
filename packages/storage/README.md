# @igloo/storage

S3-compatible storage for the server. A **connection** is one bucket, or a folder in one, with the key
that opens it.

```ts
import { checkConnection, openStore } from "@igloo/storage";

const { result, connection } = await checkConnection(input); // steps, and what it corrected
const store = openStore(connection!);
await store.list({ folder: "flows/", level: true });
const res = await store.get("flows/may.csv", { range: { suffix: 1024 } });
```

- **Nothing here deletes a file.** `Store` has no such method, and with `access: "read"` every write
  throws `ReadOnlyError` before anything is sent.
- **Keys** are relative to the connection's prefix. Empty, `.` or `..` segments, backslashes and
  control characters throw `InvalidKeyError`; listings leave such objects out.
- **Errors** are `StorageError`s with the provider's code. They never carry a key, a signature or an
  address. `problemOf` turns one into words for the owner.
- **`checkConnection`** tries each step, corrects the region and the address style, and explains what
  it can't. `locate` makes sense of whatever endpoint was pasted, before anything is sent.
- **`allowUploads`** asks the bucket the way a browser would, and sets a CORS rule only where there is
  none.

It signs with the AWS SDK and sends with Bun's `fetch` (`client.ts`).

## Tests

They run against [versitygw](https://github.com/versity/versitygw), a real S3 server:

```sh
go install github.com/versity/versitygw/cmd/versitygw@v1.8.0
bun test packages/storage
```

`startS3Server()` from `@igloo/storage/testing` gives other packages the same server.

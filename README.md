# ❄ igloo

**A clean layer over the files already in your object storage.**

Igloo is one small container you run yourself. Connect a bucket, read-only, and pick some folders. Each
one becomes a dataset with an address, a page, an API, a command line and an MCP server. Your files stay
where they are: nothing is copied, moved or uploaded.

```sql
-- any tool that reads a URL can read a file
SELECT * FROM read_parquet('https://data.example.com/flows/2026/may.parquet');
```

```sh
igloo query "select site, avg(flow) from flows group by site"
```

## Run it

```sh
docker run -d --name igloo -p 8080:8080 -v igloo:/data ghcr.io/cldixon/igloo
docker logs igloo      # shows the setup code
```

Open http://localhost:8080, choose a password and connect a bucket: Cloudflare R2, Amazon S3, Railway,
Backblaze B2, Tigris, DigitalOcean Spaces, Google Cloud Storage, MinIO, or anything else that speaks S3.

Or keep it in a repository of your own, on [Bun](https://bun.sh): `bun create igloo my-igloo`, then
`bun run start` in that folder.

For a server of your own with https, there is [a Compose file](deploy/compose.yml). For Railway, see
[deploy/README.md](deploy/README.md).

## Use it

- **Command line:** `curl -fsSL https://github.com/cldixon/igloo/releases/latest/download/install.sh | sh`,
  then `igloo login data.example.com`. [More](crates/igloo-cli/README.md)
- **AI tools:** `claude mcp add igloo -- igloo mcp`, or your igloo's own `https://data.example.com/mcp`.
- **Python:** `pip install igloo-data`, then `igloo.load("data.example.com/flows")`.
  [More](crates/igloo-python/README.md)
- **HTTP:** `https://data.example.com/api/v1`. [All of it](docs/spec.md#4-http-api)

Datasets start private. Make one public, or share it with a link that expires.

## Safe by design

- Connections are read-only until you say otherwise, and Igloo never deletes your files.
- Bucket keys are encrypted, and never shown again, logged or sent to a browser.
- Queries run on your computer or in your browser, not on the server.

## Work on it

Needs [Bun](https://bun.sh), [Rust](https://rustup.rs) and
[versitygw](https://github.com/versity/versitygw) (a local S3 server for the tests).

```sh
bun install
bun run --cwd instance dev      # a server with sample data
bun run check                   # everything CI checks
```

[docs/spec.md](docs/spec.md) says exactly how everything behaves. Released under the [MIT licence](LICENSE).

# An instance with Docker Compose

For a home server or any machine with Docker. You supply a bucket and a public HTTPS address; this
runs the rest. The container needs about 100 MB of memory.

_Checked so far: the image builds and runs with these exact restrictions, and the Compose file is
valid. Not yet: a full setup on a real domain._

## You need

- **Docker** with Compose v2.
- **A bucket** at any S3-compatible provider, used only by Igloo, and a key that works for that
  bucket only.
- **A domain name** that points to this machine, with ports 80 and 443 open to it. AT Protocol
  sign-in and your readers both need a public HTTPS address.
- **An AT Protocol account**, such as a Bluesky one.

## Setup

1. **Get the two files.** Copy `docker-compose.yml` and `.env.example` into a folder, and rename the
   second to `.env`.
2. **Fill in `.env`**: the domain, a secret (`openssl rand -hex 32`) and the bucket.
3. **Start it.** With Caddy, which gets a certificate by itself:

   ```sh
   docker compose --profile https up -d
   ```

   If you already run a web server, leave out `--profile https` and pass `https://<your domain>` on
   to `127.0.0.1:8080`.

4. **Claim it.** Get the one-time setup code from the log, then open `https://<your domain>/admin`,
   type your handle and the code, and approve the sign-in at your account's server.

   ```sh
   docker compose logs instance
   ```

5. **Let the bucket accept uploads from your browser**, with the CORS rule in
   [running an instance](../../docs/run-an-instance.md#let-browsers-reach-the-bucket). Publishing
   from the command line works without it.

## The bucket's address must be public

Readers download straight from the bucket, through links that last five minutes. So a MinIO at
`http://minio:9000` inside this Compose file won't do: give it its own HTTPS address, and use that as
`IGLOO_S3_ENDPOINT`. The files stay private either way.

## Updating

Change `IGLOO_VERSION` in `.env`, then:

```sh
docker compose pull && docker compose up -d
```

Add `--profile https` to the second command if you use Caddy.

## Backing up

What's on the disk, and what losing it means, is in
[updates and backups](../../docs/updates-and-backups.md). To copy it:

```sh
docker compose stop instance
docker run --rm -v igloo_data:/data:ro -v "$PWD":/backup alpine \
  tar -czf /backup/igloo-data.tar.gz -C /data .
docker compose start instance
```

Keep `.env` somewhere safe too: without the same `IGLOO_SECRET`, the backup's sign-in can't be read.

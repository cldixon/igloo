# Deploying Igloo

One image, `ghcr.io/cldixon/igloo`, built from [Dockerfile](Dockerfile). It listens on port 8080 and
keeps one SQLite file in `/data`. Every setting is optional:
[the list](../docs/spec.md#6-running-it).

## Railway

New service, Docker image `ghcr.io/cldixon/igloo`, then:

| Setting      | Value                                                                            |
| ------------ | -------------------------------------------------------------------------------- |
| Volume       | mounted at `/data`; the smallest is plenty                                       |
| Networking   | Generate Domain, port 8080                                                       |
| Health check | `/healthz`                                                                       |
| Variables    | `IGLOO_PASSWORD`: your password. Or leave it out, and the log shows a setup code |
| Replicas     | 1                                                                                |

The template behind the Deploy on Railway button has the same settings, and makes the password with
`${{secret(24)}}`. To use a bucket that Railway keeps in the same project, connect it in the console, or
set `IGLOO_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY` from its
variables.

## Your own machine

[compose.yml](compose.yml) runs it behind Caddy, which gets the certificate.

## Backing up

Copy `/data` while the container is stopped, or use your host's volume backups. It has the names,
descriptions, tokens and bucket connections; the files are only in your buckets.

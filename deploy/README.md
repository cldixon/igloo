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

## From a repository of your own

`bun create igloo my-igloo` makes a folder that runs the npm package `@igloo-data/instance`. Push it to
GitHub and make a Railway service from it, with a volume at `/data` and a domain. Its `igloo.yaml` can
declare buckets, and `bun update @igloo-data/instance` updates it.

## Your own machine

[compose.yml](compose.yml) runs it behind Caddy, which gets the certificate.

## Buckets in a file

Connect buckets in the console, or declare them: start from
[igloo.example.yaml](igloo.example.yaml), which has no secrets in it and can live in a repository. Put
the keys in variables, and set `IGLOO_CONFIG` to the file's path in the container. Where there is no
place for a file, as on Railway, `IGLOO_CONFIG` can be the text itself. Igloo reads it when it starts.

```sh
docker run -d --name igloo -p 8080:8080 -v igloo:/data \
  -v ./igloo.yaml:/etc/igloo.yaml:ro -e IGLOO_CONFIG=/etc/igloo.yaml --env-file .env \
  ghcr.io/cldixon/igloo
```

## Backing up

Copy `/data` while the container is stopped, or use your host's volume backups. It has the names,
descriptions, tokens and bucket connections; the files are only in your buckets.

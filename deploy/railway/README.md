# Igloo on Railway

How to run Igloo's services in one Railway project, built from this repository. If you only want to
publish data, you need just the **instance**, its disk and its bucket.

| Service     | Dockerfile                    | Disk    | Health check    | Who needs it                    |
| ----------- | ----------------------------- | ------- | --------------- | ------------------------------- |
| `instance`  | `deploy/instance/Dockerfile`  | `/data` | `/healthz`      | Everyone who publishes          |
| `main-site` | `deploy/main-site/Dockerfile` | `/data` | `/healthz`      | Igloo itself: one in the world  |
| `test-pds`  | `deploy/test-pds/Dockerfile`  | `/data` | `/xrpc/_health` | Testing with throwaway accounts |

_Checked so far: the three images build and run, with a disk owned by root as Railway's are, and
`railway.ts` type-checks and compiles to a plan. Applying `railway.ts` itself has not been checked._

> **There is no `railway.json` here on purpose.** Railway has [deprecated config as
> code](https://docs.railway.com/config-as-code): new services can't use it, and existing ones stop
> on 2027-01-01. Its replacement is [infrastructure as
> code](https://docs.railway.com/infrastructure-as-code), which is `railway.ts` in this folder.

## With the CLI

Needs Railway's CLI, 5.42.1 or later, and `npm install railway` somewhere the file can find it.

1. Set `BRANCH` at the top of `railway.ts`, and drop the services you don't want from the end.
2. `railway link` the project, then look before you apply:

   ```sh
   railway config plan --file deploy/railway/railway.ts
   railway config apply --file deploy/railway/railway.ts
   ```

   The file owns only what it declares, so nothing else in the project is touched. Secrets are made
   on the first apply and kept.

3. **Give each service an address**, which the file can't do: service, Settings, Networking,
   Generate Domain, port 8080 (or `railway domain`). Until it has one, a service stops at start and
   says that `IGLOO_PUBLIC_URL` is wrong.
4. Set what is [set by hand](#variables), and redeploy.

## By hand

For each service: New, GitHub Repo, `cldixon/igloo`, then

| Setting          | Value                                                                                |
| ---------------- | ------------------------------------------------------------------------------------ |
| Branch           | the one to run                                                                       |
| Root directory   | leave empty: the build needs the whole repository                                    |
| Dockerfile path  | from the table above, **and** the variable `RAILWAY_DOCKERFILE_PATH` set to the same |
| Watch paths      | `deploy/<service>/**`, `packages/**`, `bun.lock`, and `instance/**` or `appview/**`  |
| Volume           | mounted at `/data`; 1 GB is plenty                                                   |
| Health check     | the path from the table above, 60 seconds                                            |
| Restart policy   | on failure, 10 times                                                                 |
| Replicas         | 1. SQLite and the disk both allow only one                                           |
| Serverless/sleep | off                                                                                  |
| Start command    | leave empty                                                                          |
| Networking       | Generate Domain, port 8080                                                           |

**Set the Dockerfile path in both places.** On a real deploy the variable alone left one service on
Railway's default builder, and its build failed. In the service's settings, choose the Dockerfile builder
under Build and type the path there. The build log says which builder ran.

The containers start as root only to take over the disk, which Railway hands out owned by root, and
then become an ordinary user. `RAILWAY_RUN_UID` isn't needed.

## Variables

`${{…}}` is Railway's own syntax: type it as it is. Seal the ones marked so (the ⋮ menu next to the
variable): nobody can read them back afterwards, you included.

### `instance`

| Variable                     | Value                                                                                                 | Seal |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- | ---- |
| `PORT`                       | `8080`                                                                                                |      |
| `IGLOO_PUBLIC_URL`           | `https://${{RAILWAY_PUBLIC_DOMAIN}}`                                                                  |      |
| `IGLOO_SECRET`               | `openssl rand -hex 32`                                                                                | yes  |
| `IGLOO_SETUP_CODE`           | 8 characters or more. You type it once, to claim the instance                                         |      |
| `IGLOO_S3_ENDPOINT`          | `${{Bucket.ENDPOINT}}`                                                                                |      |
| `IGLOO_S3_REGION`            | `${{Bucket.REGION}}`                                                                                  |      |
| `IGLOO_S3_BUCKET`            | `${{Bucket.BUCKET}}`                                                                                  |      |
| `IGLOO_S3_ACCESS_KEY_ID`     | `${{Bucket.ACCESS_KEY_ID}}`                                                                           |      |
| `IGLOO_S3_SECRET_ACCESS_KEY` | `${{Bucket.SECRET_ACCESS_KEY}}`                                                                       |      |
| `IGLOO_MAIN_SITE`            | leave out for Igloo's own. `https://${{main-site.RAILWAY_PUBLIC_DOMAIN}}` for the one in this project |      |

`Bucket` is the bucket's name in the project. With another name, write that.

### `main-site`

| Variable             | Value                                                          | Seal |
| -------------------- | -------------------------------------------------------------- | ---- |
| `PORT`               | `8080`                                                         |      |
| `IGLOO_PUBLIC_URL`   | `https://${{RAILWAY_PUBLIC_DOMAIN}}`                           |      |
| `IGLOO_SECRET`       | `openssl rand -hex 32`, not the instance's                     | yes  |
| `IGLOO_ADMIN_DIDS`   | the DIDs that may approve publishers, by hand                  |      |
| `IGLOO_REPORT_EMAIL` | where people write about a dataset; optional, by hand          |      |
| `IGLOO_JETSTREAM`    | leave out. `on` only for the one production main site, by hand |      |

### `test-pds`

| Variable                                    | Value                                                    | Seal |
| ------------------------------------------- | -------------------------------------------------------- | ---- |
| `PORT`                                      | `8080`                                                   |      |
| `PDS_HOSTNAME`                              | `${{RAILWAY_PUBLIC_DOMAIN}}`. Never change it afterwards |      |
| `PDS_JWT_SECRET`                            | `openssl rand -hex 32`                                   | yes  |
| `PDS_ADMIN_PASSWORD`                        | `openssl rand -hex 16`                                   | yes  |
| `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` | `openssl rand -hex 32`                                   | yes  |
| `PDS_INVITE_REQUIRED`                       | `1` once your test accounts exist, by hand               |      |

[test-pds/README.md](../test-pds/README.md) says how to make the accounts, and what to set on the
other two services so that they can find them.

## The bucket

New, Bucket. Railway's buckets are always private and put the bucket's name in the host name, which is
what Igloo expects: leave `IGLOO_S3_FORCE_PATH_STYLE` and `IGLOO_S3_PUBLIC_URL` unset.

**Browsers need a CORS rule** to upload to it, and to read files for queries. `railway.ts` sets it.
Otherwise, with the AWS CLI and the values from the bucket's Credentials tab:

```sh
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=…
aws s3api put-bucket-cors --bucket <name> --endpoint-url <endpoint> --region auto \
  --cors-configuration file://deploy/railway/cors.json
```

The rule lets any site ask, which gives nothing away: every request still needs a link signed for one
file. The instance's self-test (`browser-uploads`) says whether it works.

## Backups

On the volume's Backups tab, turn on the daily and weekly schedules. [Railway keeps](https://docs.railway.com/enterprise/security#backups-and-recovery)
daily ones for 6 days and weekly ones for 27.

- **`main-site`: always.** Who was approved and what was hidden exists nowhere else.
- **`instance`: worth it.** Datasets come back from the bucket and your account; drafts and tokens
  don't.
- **`test-pds`: no.**

A volume backup doesn't cover the bucket. For a second copy of the data, see `igloo mirror`.

## What it costs

Railway charges for what is used: [$10 per GB of memory a month and $20 per
CPU](https://docs.railway.com/platform/compare-to-render). These services are idle most of the time, so
memory is most of the bill. Measured right after starting, on a test machine:

| Service     | Memory | Per month |
| ----------- | ------ | --------- |
| `instance`  | 87 MB  | about $1  |
| `main-site` | 62 MB  | under $1  |
| `test-pds`  | 190 MB | about $2  |

Expect more under load; look at the Metrics tab after a week. Plans start at $5 a month, and disks cost
a little extra. To keep it small:

- **One replica of each.** More would break them anyway.
- **`IGLOO_JETSTREAM` stays off**, except on the one production main site. The site has a guard that
  disconnects if too much arrives; see [the main site](../../docs/main-site.md#jetstream).
- **Don't set `IGLOO_STREAM`.** [Bucket storage is $0.015 per GB a month and downloads from it are
  free](https://docs.railway.com/storage-buckets/billing). Files streamed through the container count
  as service traffic, which is charged.
- **Set a usage limit** on the workspace. Past a hard limit everything stops, the bucket included.
- **Delete `test-pds`** when you're done testing.

## A "Deploy Igloo" template

The goal: one click makes the container, disk, bucket and secret.

**A template can create the bucket.** Railway's guide to [creating
templates](https://docs.railway.com/templates/create) doesn't mention it, in the parts I could read,
but [published templates](https://railway.com/deploy/strapi-5-headless-cms-postgres-s3-bucket) do it:
Railway lists a bucket among what that one creates, and its variables refer to it as
`${{Bucket.ENDPOINT}}` and so on, like the ones above.

What it needs:

1. **One service**, from the image `ghcr.io/cldixon/igloo-instance:<version>`. The package must be
   public. An image starts faster than a build and is what was tested. The catch: Railway [tells
   owners about updates](https://docs.railway.com/templates/updates) only when a template comes from
   a GitHub repository. Igloo's console shows its own notice, and a service made from an image can be
   set to [update itself](https://docs.railway.com/services#updating-docker-images).
2. **A volume** at `/data`, the health check `/healthz`, and a public domain on port 8080.
3. **A bucket** named `Bucket`.
4. **The variables** of `instance` above, with these two made by [template
   functions](https://docs.railway.com/templates/create#template-variable-functions), and a
   description for each:

   ```
   IGLOO_SECRET=${{secret(64, "0123456789abcdef")}}
   IGLOO_SETUP_CODE=${{secret(20)}}
   ```

   Leave `IGLOO_MAIN_SITE` out. None should be required, so that Deploy works without typing.

The easiest way is to set up a project with only the instance, check it, and use Settings, Generate
Template from Project.

**Not confirmed**, to check while making it:

- whether a template carries the bucket's CORS rule. If not, the owner has to run the command above
  before uploading from the browser, or the instance has to set the rule itself;
- whether a template can turn on volume backups. If not, the setup page should ask for it;
- whether "Generate Template from Project" includes a bucket, or it has to be added in the editor;
- whether a variable can be sealed from the start.

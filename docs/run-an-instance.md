# Run an instance

To publish datasets you run an **instance**: one small container next to a storage bucket. Your files
stay in your bucket. The names and descriptions live in your AT Protocol account. Nobody else hosts
either.

> **Before the first release.** The server, the console and the command line work together in tests on one
> machine. There are no released images or downloads yet, so Railway has to build from this repository.

## You need

- An **AT Protocol account**, such as a Bluesky one. For a team, make one under the team's own domain
  (`lab.edu`), so that the datasets outlive any one person.
- An **S3-compatible bucket**: Railway, Cloudflare R2, Amazon S3, MinIO and others.
- **Somewhere to run a container** with a small disk.

## Set it up

1. **Deploy it.** On Railway, follow [the Railway guide](../deploy/railway/README.md); a one-click
   template is planned. On your own machine, follow [the Compose guide](../deploy/compose/README.md).
2. **Open `https://<your address>/admin`** and type your handle.
3. **Enter the setup code.** It is the `IGLOO_SETUP_CODE` you set, or else in the container's log. It
   works once, and stops a stranger from claiming your fresh instance. Approve the sign-in at your
   account's own server. The instance is now yours, and only you can sign in to it.
4. **Run the self-test** in the console. It writes, reads and deletes a small file, and checks that
   strangers are refused and browsers may upload.
5. **Publish** something.

## The bucket

Give Igloo a bucket of its own and a key that works for that bucket only, not for your whole account.

| Provider              | Settings                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------- |
| Cloudflare R2         | `IGLOO_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com`, `IGLOO_S3_REGION=auto` |
| Amazon S3             | No endpoint; `IGLOO_S3_REGION=us-east-1` or yours                                         |
| Railway               | [Filled in from the bucket](../deploy/railway/README.md#instance)                         |
| MinIO and self-hosted | Its public HTTPS address as the endpoint, usually with `IGLOO_S3_FORCE_PATH_STYLE=1`      |

All of them also need `IGLOO_S3_BUCKET`, `IGLOO_S3_ACCESS_KEY_ID` and `IGLOO_S3_SECRET_ACCESS_KEY`.

> **Amazon charges you for every download**, by anyone. A popular dataset can cost real money. R2 and
> Railway don't charge for downloads. The console warns you about this too.

### A bucket you already have

Point the settings at it. Files that are already there can be published where they are, without moving
or copying them: choose them in the console, or see [publishing from the
bucket](#files-already-in-the-bucket). Igloo keeps its own files under `igloo/v1/`. To keep it to one
folder, set `IGLOO_S3_PREFIX`.

### A read-only key

If only your pipelines write to the bucket, give the instance a key that can only read and set
`IGLOO_S3_READ_ONLY=1`. Uploading and publishing from the browser are then off, and a break-in at the
instance can't change your files. Publish [from the bucket](#files-already-in-the-bucket) instead.

On AWS you can leave both key settings out and give the container a role, so there is no key to lose.
Links then stop when the role's session does, which can be sooner than five minutes.

### Let browsers reach the bucket

Uploading from the browser, and running queries on a dataset's page, need a CORS rule on the bucket.
On most providers:

```sh
aws s3api put-bucket-cors --bucket <name> --endpoint-url <endpoint> \
  --cors-configuration file://deploy/railway/cors.json
```

[That file](../deploy/railway/cors.json) allows `GET`, `HEAD` and `PUT` from any site with any header,
and exposes `ETag`. It gives nothing away, because every request still needs a signed link. Leave this
out if you publish only from the command line.

### A public bucket

If anyone may read the bucket at some address, set `IGLOO_S3_PUBLIC_URL` to it. Readers then fetch
files from there without asking your instance, so data stays available even when the instance is down.
Everything in the bucket is public then, so such an instance refuses to publish private datasets. Use a
second instance, with its own bucket, for those.

## Publish

### From the browser

In the console: make a dataset, choose public or private, add files, describe it, publish. The files go
straight from your browser to the bucket.

**Public or private is fixed at the first publish.** To change it, unpublish and publish again. A
published version never changes: publishing again makes the next one.

### From the command line

Make a **publishing token** in the console, limited to the datasets and actions it needs, with an expiry
date. Then:

```sh
igloo login --instance https://data.example.com --token-stdin < token.txt
igloo publish ./data --as lab.edu/usbr --title "Reservoir storage" --license CC-BY-4.0
igloo publish ./data --as lab.edu/usbr --note "Adds 2026"       # the next version
igloo publish ./drafts --as lab.edu/drafts --private
```

`--dry-run` shows what would happen. Files that an earlier version has aren't sent again.

### Files already in the bucket

```sh
igloo publish s3://my-bucket/exports --as lab.edu/usbr
```

The files stay where they are. `igloo` reads them once to hash them, with your own S3 credentials
(`AWS_*` variables or profile; `--endpoint` for anything but AWS). This also works with a read-only
instance.

### From GitHub Actions

Store the token as the repository secret `IGLOO_TOKEN`:

```yaml
name: Publish the data
on:
  schedule:
    - cron: "17 6 * * *"
permissions:
  contents: read
jobs:
  publish:
    runs-on: ubuntu-latest
    env:
      IGLOO_VERSION: 0.2.0
      IGLOO_INSTANCE: https://data.example.com
      IGLOO_TOKEN: ${{ secrets.IGLOO_TOKEN }}
    steps:
      - uses: actions/checkout@v7
      - name: Install igloo
        run: |
          base=https://github.com/cldixon/igloo/releases/download/v$IGLOO_VERSION
          file=igloo-$IGLOO_VERSION-linux-x64.tar.gz
          curl -fsSLO "$base/$file" -O "$base/SHA256SUMS"
          sha256sum --check --ignore-missing SHA256SUMS
          tar -xzf "$file"
          echo "$PWD/igloo-$IGLOO_VERSION-linux-x64" >> "$GITHUB_PATH"
      - run: ./make-data.sh out
      - run: igloo publish out --as lab.edu/usbr --note "Run $GITHUB_RUN_NUMBER"
```

The version has to be one that [was released](https://github.com/cldixon/igloo/releases). If nothing
changed, no new version is made. _This works from the first release on, and hasn't been run
in GitHub Actions yet._

## Share a private dataset

Add people by handle, in the console or with a token that may `share`:

```sh
igloo share lab.edu/drafts sam.example.com
igloo members lab.edu/drafts
igloo unshare lab.edu/drafts sam.example.com
```

They read it with their own account, as in the [quick start](quick-start.md#private-datasets). Your
account's server must support AT Protocol Spaces; the console tells you if it doesn't.

Three things to know first:

1. **Private means access-controlled, not encrypted.** Your storage provider and whoever runs your
   account's server could read what they hold.
2. **Removing someone isn't instant.** They get no new links from that moment. Links they already have
   work for up to five minutes, and the dataset's description can stay readable for up to ten. What they
   have downloaded is theirs.
3. **Your instance knows who asked.** It logs which account asked for which private dataset, and when,
   and you can see that log.

## Being listed on Igloo's site

Publishing a public dataset tells [the main site](main-site.md) about it. The first time, a person
there looks at your account before anything is listed. Loading the dataset by name works from the start
and never needs that site. To stay off it, set `IGLOO_MAIN_SITE` to nothing.

## All settings

They are environment variables, listed in [the spec](spec/format.md#7-settings). Next:
[updates and backups](updates-and-backups.md), and [who holds which key](security.md).

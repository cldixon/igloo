# Updates and backups

For whoever runs an instance. For the main site, see [its own page](main-site.md).

## Update

Each release is a numbered image, `ghcr.io/cldixon/igloo-instance:X.Y.Z`. `X.Y` follows the fixes to
that version and `latest` follows everything. The instance checks GitHub for newer releases and the
console says when there is one. **Do update**: a flaw in an old version is yours until you do.

It's one step. The database changes itself when the new version starts.

| Where                | How                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------- |
| Compose              | Change `IGLOO_VERSION` in `.env`, then `docker compose pull && docker compose up -d`     |
| Railway, image       | Change the image's version in the service's settings, or let Railway do it on a schedule |
| Railway, from GitHub | Push or merge to the branch it follows                                                   |

The instance is away for some seconds meanwhile. **Going back** to an older version isn't supported once
a newer one has changed the database. Restore a backup from before, or start with an empty disk and
[rebuild](#rebuild).

You can check that an image was built from this repository:

```sh
gh attestation verify oci://ghcr.io/cldixon/igloo-instance:X.Y.Z --repo cldixon/igloo
```

_No release has been made yet._

## What is where

| What                                               | Where                    | If it is lost                          |
| -------------------------------------------------- | ------------------------ | -------------------------------------- |
| Your files, and each version's list of them        | The bucket               | **Gone**, unless there is another copy |
| Names, descriptions, versions, who may read        | Your AT Protocol account | Your account's server looks after it   |
| Your sign-in, drafts, tokens, the log of who asked | The disk (`/data`)       | An inconvenience; see below            |
| Settings and `IGLOO_SECRET`                        | The deployment           | Set them again                         |

**So back up the bucket first.** Turn on versioning at the provider if it has it, or keep a second copy
elsewhere:

```sh
igloo mirror lab.edu/usbr --to s3://second-bucket/igloo --endpoint https://…
```

Back up the disk too, with Railway's [volume backups](../deploy/railway/README.md#backups) or [a copy of
the Compose volume](../deploy/compose/README.md#backing-up). It holds your sign-in, encrypted with
`IGLOO_SECRET`, so keep the backup private and the secret somewhere else.

## Rebuild

If the disk is gone:

1. Deploy again with the same address, bucket and settings, and an empty disk.
2. Open `/admin`, sign in with the same account and enter the setup code.

Claiming reads your account's records and checks each version's list in the bucket, and your published
datasets are back, private ones too, with their versions and members. Drafts, publishing tokens and the
log can't come back. Make new tokens for your pipelines.

If you moved to a new address, save the instance's settings once in the console. That corrects the
address in your account and in your datasets.

## Replace the bucket key

Do this now and then, and at once if it may have leaked.

1. Make a second key at the provider, for the same bucket.
2. Put it in `IGLOO_S3_ACCESS_KEY_ID` and `IGLOO_S3_SECRET_ACCESS_KEY`, and restart.
3. Run the self-test in the console.
4. Delete the old key. Links signed with it stop working at that moment; readers' tools ask for new ones.

For a Railway bucket that is referred to by variables, resetting its credentials does all of this: the
old key stops at once and Railway restarts the services that use it.

## Replace `IGLOO_SECRET`

Only if it leaked. It encrypts your sign-in on the disk, and nothing else uses it: published data,
tokens and browser sessions don't depend on it.

> **Today, changing it breaks signing in** until you also remove what the old one encrypted, because the
> instance can't read its own signing key any more. A fix is planned.

1. If it may have leaked together with the disk, first sign out everywhere, or revoke the instance's
   access at your account's server.
2. Change the variable and restart.
3. Remove the old encrypted values, then restart once more. With Compose:

   ```sh
   docker compose exec instance bun -e '
     const { Database } = require("bun:sqlite");
     const db = new Database("/data/igloo.sqlite");
     db.run("DELETE FROM settings WHERE key = ?", ["oauth_signing_jwk"]);
     db.run("DELETE FROM oauth_sessions");'
   docker compose restart instance
   ```

   On Railway, run the `bun -e` part in a shell on the service (`railway ssh`).

4. Sign in again. Until you do, nothing can be published.

# Who holds which key

Igloo spreads its keys out, so that no single place can open everything. The main site has no key to
anyone's bucket, and an instance has keys only to its owner's things.

| Credential                                            | Held by                                             | Lasts                                                     | How to cut it off                                                             | What a leak exposes                                                                      |
| ----------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **Bucket key**                                        | The owner's instance, as a deployment setting       | Until replaced. AWS roles renew themselves                | At the storage provider; [how](updates-and-backups.md#replace-the-bucket-key) | Everything in that bucket: reading, changing, deleting, unpublished files too            |
| **AT Protocol session**                               | The owner's instance, encrypted with `IGLOO_SECRET` | Until sign-out, or as long as the account's server allows | Sign out everywhere in the instance, or revoke it at the account's server     | Igloo's records and the lists of who may read. Not posts, messages or the account itself |
| **Publishing token** (`igloo_pat_…`)                  | A pipeline or a person's computer                   | Until the expiry date its owner chose, if any             | In the instance's console, at once                                            | What it was allowed: publishing, sharing or reading, for the datasets it names           |
| **One-time read token**                               | A reader's tool, then the owner's gate              | One use, within about a minute                            | Remove the reader                                                             | One read of one private dataset                                                          |
| **Space credential**, for a private dataset's records | A reader's tool                                     | 10 minutes by default                                     | Remove the reader; it then runs out                                           | Little alone: it is tied to a key that never leaves the reader's tool                    |
| **Signed link**                                       | Whoever was given it                                | 5 minutes (`IGLOO_LINK_SECONDS`, at most an hour)         | It runs out, or replace the bucket key                                        | One file, to anyone who has the link                                                     |
| **Signed upload link**                                | The owner's browser or tool                         | An hour, or a day for parts of large files                | It runs out, or replace the bucket key                                        | Writing one object that isn't published yet                                              |
| **Main-site sign-in**                                 | The person's browser, and the main site, encrypted  | 30 days                                                   | Sign out                                                                      | Who the person is. It can't publish or share. An admin's can approve and hide            |

Two settings matter as much as the keys: **`IGLOO_SECRET`** opens the sign-in on the disk, so whoever has
both the secret and a copy of the disk has the session; and the **setup code** claims an instance that
has no owner yet, and is worth nothing afterwards.

## What protects what

- **Readers are checked every time.** For a private dataset the gate asks the owner's account server on
  every request and remembers nothing. If that server is down, private reads stop; public ones don't.
- **Files are named by their hash.** Tools check what they download, so a tampered bucket or mirror gives
  an error, not wrong data. Hashes reveal a change; only a second copy undoes it.
- **Refusals all look the same.** A private dataset, a missing one and a denied one give one answer.
- **Keys stay out of sight.** A bucket key is never put in a record, the database, a browser, a log or an
  error message.

## What isn't protected

- **Private isn't encrypted.** The storage provider and the account's server can read what they hold.
- **Removal isn't instant**, and nothing takes back what someone has downloaded. See
  [sharing](run-an-instance.md#share-a-private-dataset).
- **Descriptions are written by strangers.** Igloo shows them as plain text and marks them for AI agents,
  but neither makes them true or harmless.

## If something leaks

| What                | Do this first                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Bucket key          | [Replace it](updates-and-backups.md#replace-the-bucket-key), then `igloo verify <name> --remote` for each dataset               |
| Publishing token    | Revoke it in the console, and look at `igloo log <name>` for versions you didn't make                                           |
| The instance itself | Replace the bucket key, revoke its access at your account's server, deploy afresh and [rebuild](updates-and-backups.md#rebuild) |
| `IGLOO_SECRET`      | [Replace it](updates-and-backups.md#replace-igloo_secret)                                                                       |

The rules the gate follows are in [its README](../instance/src/gate/README.md) and in [the
spec](spec/format.md#4-locations). Found a flaw? Report it privately under **Security** on
[GitHub](https://github.com/cldixon/igloo/security) rather than in an issue. _The code hasn't had an
outside review yet._

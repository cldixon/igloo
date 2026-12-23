# The main site

For whoever runs Igloo's main site: the public index at igloo.cldixon.dev (the new version isn't live
there yet). Publishers and readers don't need this page.

The site reads public dataset records from their owners' accounts and offers search, pages, a JSON API
and MCP. It holds no files, no bucket keys and no private datasets. If it is down, known names still
load.

One container, one SQLite file. Deploying it is in [the Railway guide](../deploy/railway/README.md), and
its workings are in [`appview/README.md`](../appview/README.md).

## Settings

| Variable             | Meaning                                                                       |
| -------------------- | ----------------------------------------------------------------------------- |
| `IGLOO_PUBLIC_URL`   | Its own address, `https://…`. Required                                        |
| `IGLOO_SECRET`       | `openssl rand -hex 32`. Encrypts sign-ins on the disk. Required               |
| `IGLOO_ADMIN_DIDS`   | Who may approve and hide, as DIDs separated by commas                         |
| `IGLOO_REPORT_EMAIL` | Shown on the policy page, for reports by email                                |
| `IGLOO_JETSTREAM`    | `on` for the live stream of new records. Default off; [see below](#jetstream) |

The rest are in [`appview/README.md`](../appview/README.md#settings). Without `IGLOO_ADMIN_DIDS` nobody
can approve a publisher, so nothing is ever listed.

Don't change `IGLOO_SECRET` casually: for now it breaks signing in, admins included. The [way
out](updates-and-backups.md#replace-igloo_secret) is the same as for an instance, with the file
`/data/main-site.sqlite`. Never start over with an empty disk here.

## Looking after it

Sign in and open `/admin`.

- **New publishers.** Nothing of a new account is shown until someone approves it. Look at what it
  publishes, then approve or block. Approval is per account, once, and covers what it publishes later.
- **Reports.** Every dataset and publisher has a report link. Look, act if needed, close the report.
- **Hide** takes one dataset off the site; **block** takes a whole account off. Both need a reason, can
  be undone, and stay in force when the index is rebuilt. Unblocking puts the account back in the queue.
- **Log.** Every decision, with who and why.
- **System.** Counts, waiting jobs and Jetstream's state.

Hiding doesn't delete anything. The files are the owner's, and anyone with the name can still load them.
Illegal content has to be taken up with the owner's storage provider and account host too.

## How it hears about new data

Three ways, each only a hint to go and read the owner's account:

1. **The instance tells it**, right after publishing. This is enough for ordinary use.
2. **Once a day** it checks every account it knows, and asks the network's relay for new ones.
3. **Jetstream**, if on, reports new records from anywhere within seconds.

## Jetstream

Jetstream is a feed of everything happening on AT Protocol. Taking too much of it is the one way this
site could become expensive. So:

- It is **off** unless `IGLOO_JETSTREAM=on`. Turn it on only for the one production site, never on test
  or preview copies.
- It asks for Igloo's records only, and refuses to start without that filter.
- Above 16 KB a second for a minute (`IGLOO_JETSTREAM_MAX_KBPS`) it disconnects and stays off until the
  server restarts. The admin pages say so in red.
- It logs how much it received every few minutes.

The older `/subscribe` address sends every account's changes whatever you ask for: about 14 GB a month,
none of it Igloo's. Use the newer one. Until the code's own default is changed, set it:

```
IGLOO_JETSTREAM_URL=wss://jetstream2.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents
```

After turning it on, look at the log after ten minutes and at Railway's network graph the next day.
Leaving it off loses little: data published from an instance is still announced at once.

## Backups

**Turn on disk backups, daily and weekly.** The index can be rebuilt from the network. Who was approved,
what was hidden and why, and people's reports can't: this disk is the only copy.

Try a restore before you need one. A restored site catches up with the network by itself within a day.

## Updating

As for [an instance](updates-and-backups.md#update), with the image `ghcr.io/cldixon/igloo-main-site`.
There is one server, so each update is a pause of some seconds.

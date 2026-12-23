# Spaces and gate test

Shares one private file between two people through an AT Protocol Space and a small gate, and checks
that nobody else can get it. It is the first task of the [build plan][plan] (IGL-1 in Linear).

Everything runs on one machine: two real PDSes, so that the owner and the readers are on different
servers, and a real S3 server holding a private bucket. No live account or cloud bucket is used.

This is an experiment. It is outside the Bun workspace, and nothing ships from it.

## Run it

Needs Node 22.18 or newer, and Go to install the S3 server.

```sh
go install github.com/versity/versitygw/cmd/versitygw@latest
npm ci
npm start               # about 10 seconds
npm run start:wait      # also waits 10 minutes for a removed member's credential to expire
```

Set `VERSITYGW` if the binary is not on your `PATH`.

## What it showed

Run on 23 December 2026 with `@atproto/pds` 0.7.3 and `@atproto/space` 0.1.3. Every check passed.

- **One Space per dataset, named after the dataset, works.** The Space's address is
  `at:space/<owner>/<type>/usbr`, so a client can build it from `handle/usbr`.
- **A stranger learns nothing.** The owner's PDS and the gate answer the same way for a private
  dataset and one that does not exist. Neither the public repo nor the event stream mentions it. The
  exception is a deleted Space: the PDS tells anyone who names it that it was deleted.
- **Only the owner can grant access.** The gate refused real permission from another owner, forged
  permission, permission for the owner's other dataset, and a copied credential without its key.
- **Only published files leave the bucket.** Unlisted paths, edited links and expired links all fail.

## Removing a member

There are two ways for a gate to check permission, and they differ in how fast removal works.

|                                  | Reader shows a Space credential | Reader shows a one-time token  |
| -------------------------------- | ------------------------------- | ------------------------------ |
| How the gate decides             | Checks the signature itself     | Asks the owner's PDS each time |
| New links after removal          | Up to 10 minutes                | None                           |
| Gate knows who is reading        | No                              | Yes                            |
| Works if the owner's PDS is down | Until the credential expires    | No                             |

The measured time matches: a credential issued just before removal was last accepted 604 seconds after it.

**Use one-time tokens at the gate.** Links already handed out still work until they expire, so their
lifetime is the real delay. Records in the Space stay readable for up to 10 minutes either way,
because the PDS accepts a credential until it expires. PDS 0.7.3 can receive a notice that a
credential was revoked, but nothing in it sends one when a member is removed.

## What the format and gate need

- A gate that accepts Space credentials needs its own identity (a DID) and must refuse requests
  addressed to any other service. The signature covers only the credential and who it is for, so a
  request made for a PDS could otherwise be reused at the gate. One-time tokens avoid this.
- One request should be able to ask for many files, because each one-time token works once.
- A gate that receives a one-time token could use it to read that Space's records itself. That gives
  nothing new to an owner's own gate, but it matters if someone else runs a mirror of private data.
- Reading a record with a credential also needs the owner's `#atproto_kem` key, so the owner's DID
  document has to list one.

## Not covered

A live PDS with real accounts, a cloud bucket, the gate inside a container, and limiting the app's
sign-in to Igloo's own records. Each is a separate M0 issue.

[plan]: https://claude.ai/artifact/D4s5ruQxbE9MLnu56pnwYc

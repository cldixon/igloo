# A test account server

A real AT Protocol PDS (`@atproto/pds` 0.7.3, which has Spaces), for trying a deployed Igloo with
throwaway accounts. Nobody's real account belongs here: there is no email, so no password recovery,
and no promise that it will still be there tomorrow.

It is configured with the official PDS's environment variables. `server.mjs` fills in the ones a test
server wants and says which are missing. Running it on Railway is in
[the Railway guide](../railway/README.md).

| Variable                                    | Meaning                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------- |
| `PDS_HOSTNAME`                              | Its public host name, without `https://`. Default on Railway: the service's own |
| `PDS_JWT_SECRET`                            | `openssl rand -hex 32`                                                          |
| `PDS_ADMIN_PASSWORD`                        | `openssl rand -hex 16`                                                          |
| `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` | `openssl rand -hex 32`. Controls every account's identity                       |
| `PDS_DATA_DIRECTORY`                        | Default `/data`: accounts, records and blobs                                    |
| `PDS_DID_PLC_URL`                           | Default `https://plc.directory`                                                 |
| `PDS_INVITE_REQUIRED`                       | Default `0`: anyone who finds it can make an account                            |

## Making accounts

```sh
node deploy/test-pds/create-account.mjs https://<pds-host> maya.<pds-host> '<a long password>'
node deploy/test-pds/create-account.mjs https://<pds-host> sam.<pds-host> '<another>'
```

It needs Node 22 or later and nothing installed, and prints the account's DID. Then set
`PDS_INVITE_REQUIRED=1` and redeploy, so strangers can't use the server.

**Each account is entered in the public PLC directory for good.** Deleting the server doesn't remove
it. Use names that say nothing about anyone, and few of them.

## Letting Igloo find the handles

A handle is normally looked up in DNS or at `https://<handle>/`. A Railway address has no wildcard
below it, so `maya.<pds-host>` leads nowhere, and Igloo has to ask this server instead:

| Where                   | Setting                                    |
| ----------------------- | ------------------------------------------ |
| `instance`              | `IGLOO_HANDLE_RESOLVER=https://<pds-host>` |
| `main-site`             | `IGLOO_HANDLE_SERVICE=https://<pds-host>`  |
| The CLI, MCP and Python | `IGLOO_HANDLE_RESOLVER=https://<pds-host>` |

(The spec gives both servers `IGLOO_HANDLE_RESOLVER`. The main site doesn't read it yet; setting both
there does no harm.)

Signing in then works by typing the handle. Typing the DID works without any of this. With a domain of
your own and a wildcard record (`*.pds.example.com`) pointing at the service, none of it is needed.

Take these settings out again when you go back to real accounts.

## What was tested

Built as a container, with a local PLC directory instead of the real one, so that no test identity was
published: it starts on a disk owned by root, makes two accounts, answers `resolveHandle`, and with
password sessions creates a Space, adds and removes a member, and answers the gate's permission check
rightly each time. Accounts survive a restart. Not tested: signing in with OAuth over a real HTTPS
address, and the real PLC directory.

# igloo

The command for Igloo datasets: find, download, verify, publish and share files published from
people's own storage.

```sh
igloo get cldixon.com/usbr                   # download; every byte is checked
igloo info cldixon.com/usbr@3                # what is in version 3
igloo cat cldixon.com/usbr flows.csv         # the first rows, without downloading
igloo search "reservoir storage" --type DOUBLE

igloo login maya.example.com                 # to read private datasets shared with you
igloo login --instance https://data.example.com --token-stdin < token.txt   # to publish
igloo publish ./out --as maya.example.com/flows --note "Adds 2026"
igloo publish ./out --as maya.example.com/drafts --private
igloo share maya.example.com/drafts sam.example.org
igloo edit maya.example.com/flows --title "Daily flows" --tag water         # no new version
igloo mirror maya.example.com/flows --to s3://backup/igloo --public-url https://… --add-location
igloo locations maya.example.com/flows       # and --add, --remove
```

`igloo help <command>` has the rest. Every command takes `--json`.

## Signing in

There are two kinds of sign-in, and published data needs neither.

- **An account** (`igloo login <handle>`) reads private datasets shared with it. The Python package
  and the MCP server use it too.
- **A publishing token** (`igloo login --instance <url>`) is made in an instance's console, and
  publishes and shares through that instance. In a pipeline, set `IGLOO_INSTANCE` and `IGLOO_TOKEN`
  instead. `IGLOO_TOKEN` alone is not enough, unless you are logged in to the owner's instance: a
  token is never sent to an address that was only found in someone's public record.

Both are kept in the system's keychain, or without one in a file that only you can read.
`igloo whoami` lists them and `igloo logout` forgets them.

## `igloo mcp`, and why it has no SQL

`igloo mcp` is an [MCP](https://modelcontextprotocol.io) server on stdin and stdout, with the tools
`search`, `describe`, `preview` and `download`, and for those logged in to an instance `publish`,
`share` and `unshare`. See [igloo-mcp](../igloo-mcp/README.md) for how to add it to a client.

The released `igloo` has no `query` tool. SQL needs a query engine that is bigger than everything else
here: 79 MB against 33 MB on Linux. If you want it, use the `igloo-mcp` program, which is the same server with SQL,
or build it in:

```sh
cargo install --path crates/igloo-cli                  # without SQL
cargo install --path crates/igloo-cli --features sql   # with it
```

Build `igloo` and `igloo-mcp` with separate cargo commands. Asked for both at once
(`cargo build -p igloo-cli -p igloo-mcp`, or `--workspace`), cargo gives the shared code the features
of both, and `igloo` has SQL in it after all.

## Settings

| Variable                                 | Meaning                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| `IGLOO_ACCOUNT`                          | Which signed-in account to read as. Default: the last one that signed in   |
| `IGLOO_INSTANCE`, `IGLOO_TOKEN`          | An instance and its publishing token, instead of the saved ones            |
| `IGLOO_MAIN_SITE`                        | Where `search` looks. Default `https://igloo.cldixon.dev`                  |
| `IGLOO_CACHE_DIR`, `IGLOO_CONFIG_DIR`    | Where downloads and sign-ins are kept                                      |
| `IGLOO_KEYCHAIN`                         | `0` keeps sign-ins in a file even if there is a keychain                   |
| `IGLOO_ALLOW_LOOPBACK`                   | `1` follows records and links that point to this computer, for development |
| `IGLOO_PLC_URL`, `IGLOO_HANDLE_RESOLVER` | Another AT Protocol network, for development                               |
| `AWS_*`                                  | Your own S3 credentials, for `mirror` and `publish s3://…`                 |

## Tests

See [tests/README.md](tests/README.md).

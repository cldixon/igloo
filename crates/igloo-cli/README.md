# igloo

The command line for [Igloo](https://github.com/cldixon/igloo), a layer over your own object storage:
browse, query, download and share the datasets of an instance.

```sh
igloo login data.example.com               # opens the browser; --token reads one from stdin
igloo ls                                   # datasets; igloo ls flows lists its files
igloo info flows                           # files, columns and README
igloo head flows/may.csv                   # the first rows
igloo query "select site, avg(flow) from flows group by site"
igloo get flows -o ./flows                 # resumes, and skips what is there already
igloo put flows june.csv --to 2026         # needs a writable bucket
igloo share flows may.csv --days 7         # a link that expires; --list, --revoke <id>
igloo                                      # browse in the terminal
```

For an instance's owner:

```sh
igloo bucket add                           # asks for what it needs, and checks it
igloo bucket browse main
igloo add flows --bucket main --folder flows/
igloo edit flows --title "River flows" --public
igloo forget flows                         # its files stay in the bucket
```

`igloo help <command>` has the rest. Every command takes `--json`. With several instances, give the
address too, as in `data.example.com/flows`, or use `--instance`. Share links work as names.

## SQL

A dataset is a table when its CSV, Parquet, JSON Lines and Arrow files share columns, and a file is
always one: `select * from "flows/2026/may.parquet"`. Queries run on this computer and download only
the bytes they need. They can't write, read local files or reach other addresses.

## MCP

`igloo mcp` is an [MCP](https://modelcontextprotocol.io) server on stdin and stdout, with the tools
`list_datasets`, `describe_dataset`, `list_files`, `preview_file`, `query` and `download_file`:

```sh
claude mcp add igloo -- igloo mcp
```

`--allow-write` adds `create_share_link` and `update_dataset`; no tool can make a dataset public.
Downloads go to one folder, `Downloads/igloo` unless you give `--download-dir`. Names, READMEs and
rows are marked as untrusted data.

## Settings

| Variable                        | Meaning                                                      |
| ------------------------------- | ------------------------------------------------------------ |
| `IGLOO_INSTANCE`, `IGLOO_TOKEN` | sign in without `igloo login`, for CI                        |
| `IGLOO_CONFIG_DIR`              | where sign-ins are kept                                      |
| `IGLOO_KEYCHAIN=0`              | keep tokens in a private file there, not the system keychain |
| `IGLOO_DOWNLOAD_DIR`            | the same as `igloo mcp --download-dir`                       |
| `IGLOO_S3_SECRET_ACCESS_KEY`    | the secret for `igloo bucket add`, instead of a prompt       |

A token is only ever sent to the instance it was made for, never to a bucket. Secrets are taken from a
prompt, stdin or the environment.

## Working on it

`cargo test -p igloo-cli` needs no network. `tests/e2e.sh` runs the command, the MCP server and the
Python package against a real instance.

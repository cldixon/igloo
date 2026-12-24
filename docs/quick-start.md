# Quick start: load a dataset

An Igloo dataset is a set of files with a name, like `cldixon.com/usbr`. The files sit in their owner's
own storage. You load them by name, and every byte is checked against what the owner published.

You don't need an account for public data.

> **Before the first release.** `igloo-data` isn't on PyPI and there are no downloads yet, so for now
> use "From source" below. The names in the examples are examples.

## In Python

```sh
pip install igloo-data
```

```python
import igloo

table = igloo.load("cldixon.com/usbr")                    # an Arrow table
table = igloo.load("cldixon.com/usbr", columns=["flow"])  # downloads only that column

ds = igloo.dataset("cldixon.com/usbr")
print(ds.pinned)                         # the exact name of what you loaded
print([f.path for f in ds.files])

df = ds.to_pandas()                      # or ds.to_polars()
ds.to_duckdb().aggregate("avg(flow)").show()
```

pandas, Polars and DuckDB are extras: `pip install "igloo-data[pandas,polars,duckdb]"`. The rest is in
[the package's README](../crates/igloo-python/README.md).

## On the command line

Download `igloo` for macOS or Linux from [the releases](https://github.com/cldixon/igloo/releases), and
[check it](release-binaries.md#checking-a-download).

```sh
igloo search reservoir                             # find something
igloo info cldixon.com/usbr                        # what it is, its licence, files and columns
igloo cat cldixon.com/usbr flows.csv --head 5      # the first rows, without downloading it all
igloo get cldixon.com/usbr --output data           # download it
igloo verify data                                  # check the copy again, offline
```

Every command has `--help`, and `--json` for scripts.

## Names

| Name                      | Means                                              |
| ------------------------- | -------------------------------------------------- |
| `cldixon.com/usbr`        | the latest version                                 |
| `cldixon.com/usbr@3`      | version 3                                          |
| `did:plc:…/usbr@sha256:…` | exactly these bytes, for ever: the **pinned** name |

Use the pinned name in papers, and in code whose result must not change. Python has it as `ds.pinned`,
and `igloo info` prints it.

## Private datasets

If someone has shared a dataset with you, sign in with the account they shared it with:

```sh
igloo login you.example.com      # opens your browser
igloo get lab.edu/drafts
```

Python and the MCP server use the same sign-in, so `igloo.load("lab.edu/drafts")` then works too. "Not
found, or you do not have access" is one message on purpose: Igloo doesn't tell strangers which private
datasets exist.

## With an AI agent

`igloo mcp` is a local [MCP](https://modelcontextprotocol.io) server that can find, preview and download
datasets, private ones included once you have signed in:

```sh
claude mcp add igloo -- igloo mcp
```

The separate `igloo-mcp` program, in the same download, can also run SQL on them. More in [its README](../crates/igloo-mcp/README.md).

## From source

With [Rust](https://rustup.rs) 1.95 or later:

```sh
cargo install --locked --git https://github.com/cldixon/igloo igloo-cli igloo-mcp
```

For Python, see [working on the package](../crates/igloo-python/README.md#working-on-this-package).

## Publish your own

That takes an instance of your own: [running an instance](run-an-instance.md).

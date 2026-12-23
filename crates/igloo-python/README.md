# igloo-data

Load datasets by name from people's own storage. Every byte is checked against what the owner
published, wherever it came from.

```
pip install igloo-data
```

```python
import igloo

table = igloo.load("cldixon.com/usbr")  # a pyarrow Table
table = igloo.load("cldixon.com/usbr", columns=["flow"])  # downloads only that column

ds = igloo.dataset("cldixon.com/usbr")
print(ds.pinned, [f.path for f in ds.files])
df = ds.to_polars()  # or to_pandas(), to_arrow()
ds.to_duckdb().aggregate("avg(flow)").show()  # or duckdb.sql("FROM usbr")
```

## Names

`cldixon.com/usbr` is the latest version of the dataset `usbr`, published by the owner of
`cldixon.com`. Add `@3` for version 3. `ds.pinned` is the name that always means exactly the same
bytes, `did:plc:…/usbr@sha256:…`: use it in papers and in code that must not change under you.
Tables from `load` have it in `table.schema.metadata[b"igloo.pinned"]`.

## Reading

- `igloo.load(name, files=, columns=, limit=, verify=, cache=)` reads all of a dataset's tables as
  one: Parquet, CSV, TSV, JSON Lines and Arrow files. If they do not have the same columns, choose
  with `files=`. Other files, `.json` included, are left out.
- `ds.scan(path, columns=, limit=)` gives record batches as they arrive, for data that does not fit
  in memory. The reader, and `ds` itself, work wherever an Arrow stream does:
  `polars.DataFrame(ds)`, `pyarrow.table(ds.scan("a.parquet"))`.
- `ds.open(path)` is a read-only binary file. Reading part of it downloads only that part.
- `ds.download(dir)` saves the files.
- `ds.to_duckdb(con)` registers a view named after the dataset.

`to_polars` and `to_duckdb` need the `polars` and `duckdb` extras: `pip install
"igloo-data[polars]"`.

## Private datasets

Sign in once with the [`igloo`](../igloo-cli/README.md) command, and `igloo.load` can read what was
shared with you:

```
igloo login maya.example.com
```

There is nothing to do in Python: every call uses whoever is signed in on this computer at that
moment. Set `IGLOO_ACCOUNT` to choose between several accounts. On a server without a browser, use
`igloo login <handle> --password-stdin`. Published datasets never need an account.

## When something is wrong

A dataset can be stored in several places. If one is down or serves wrong bytes, the next is used,
and `ds.problems` says what happened.

- `igloo.NotFound`: there is no such thing, or you do not have access. The two look the same on
  purpose.
- `igloo.VerificationError`: no location had the right bytes. You never get the wrong ones.
- `igloo.IglooError`: everything else, and the base class of both.

`verify=False` only matters for large files whose publisher left out the data for checking parts:
it lets you read a part of such a file unchecked.

## The cache

Files are kept on disk under their hash, so loading the same data again needs no download.
`igloo.cache.usage()` says where and how much, `igloo.cache.clear()` empties it, and
`igloo.cache.clear(private_only=True)` removes what came from private datasets. `IGLOO_CACHE_DIR`
moves it.

## Working on this package

From `crates/igloo-python`, with Rust and [uv](https://docs.astral.sh/uv/):

```
uv venv && uv pip install --group test pyarrow
uv run --no-sync maturin develop
uv run --no-sync pytest
```

`uv run --no-sync maturin build --release` makes one wheel for Python 3.10 and later.

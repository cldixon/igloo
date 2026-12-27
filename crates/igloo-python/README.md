# igloo-data

Load datasets from an [Igloo](https://github.com/cldixon/igloo) instance, a layer over your own object
storage, as Arrow tables.

```
pip install igloo-data
```

```python
import igloo

table = igloo.load("data.example.com/flows")  # a pyarrow Table
table = igloo.load("data.example.com/flows", files="2026/*.parquet", columns=["flow"])

ds = igloo.dataset("data.example.com/flows")
print(ds.title, [f.path for f in ds.files])
df = ds.to_polars()  # or to_pandas(), to_arrow()
ds.to_duckdb().aggregate("avg(flow)").show()

igloo.datasets("data.example.com")  # what is there
igloo.query('select site, avg(flow) from "data.example.com/flows" group by site')
```

`to_pandas`, `to_polars` and `to_duckdb` need the extra of that name: `pip install
"igloo-data[polars]"`.

## Reading

- `igloo.load(name, files=, columns=, limit=)` reads a dataset's tables as one: Parquet, CSV, TSV, JSON
  Lines and Arrow files. If they do not have the same columns, choose with `files=`. Of Parquet files,
  only the chosen columns are downloaded.
- `ds.scan(path, columns=, limit=)` gives record batches as they arrive, for data that does not fit in
  memory.
- `ds.open(path)` is a read-only binary file. Reading part of it downloads only that part.
- `ds.download(dir)` saves the files, and skips what is there already.
- `igloo.query(sql)` runs a SELECT on this computer. Datasets, and files in double quotes, are tables.

## Private datasets

Sign in once with the [`igloo`](https://github.com/cldixon/igloo/tree/main/crates/igloo-cli) command,
`igloo login data.example.com`. After that the address can be left out: `igloo.load("flows")`. Without
the command, set `IGLOO_INSTANCE` and `IGLOO_TOKEN`, or give `token=`. Public datasets need neither.

Errors are `igloo.IglooError`. `igloo.NotFound` is one of them: there is no such thing, or you may not
see it. The two look the same on purpose.

## Working on this package

From `crates/igloo-python`, with Rust and [uv](https://docs.astral.sh/uv/):

```
uv venv && uv pip install --group test pyarrow
uv run --no-sync maturin develop
uv run --no-sync pytest
```

`uv run --no-sync maturin build --release` makes one wheel for Python 3.10 and later.

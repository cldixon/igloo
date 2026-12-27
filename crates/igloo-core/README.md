# igloo-core

What the [`igloo` command](../igloo-cli/README.md) and the [Python package](../igloo-python/README.md)
share: a client for the API of an Igloo instance, and Arrow and SQL over its files.

- `Client` knows the instances someone is signed in to. `Instance` has the API's methods, `Dataset`
  the files and tables of one dataset, and `RemoteFile` one file: ranges, rows, downloads.
- `sql::query` runs read-only DataFusion SQL. Dataset and file names are the only tables there are:
  a query can't read local files, write, or reach any other address.
- A token goes to the origin it was made for and nowhere else. The client follows no redirects; the
  link to a bucket is fetched separately, without the token, and errors name only its host.

The contract is [docs/spec.md](../../docs/spec.md). `tests/common` is an instance and a bucket in one
process, which the command line's tests use too.

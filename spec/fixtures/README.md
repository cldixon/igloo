# Shared test files

Both the Rust and the TypeScript suites must pass these. They follow `docs/spec/format.md`.

- `names.json`: names that parse, with the expected parts, and names that must be rejected.
- `records.json`: valid and invalid `dataset`, `version` and `instance` records.
- `manifest.valid.json`: a manifest, stored as exact bytes. Its sha256 is `d54c2abcdc34666562543dad148756e1c53d2109e18354494e49f60e206bc659` and its size is 426 bytes. Do not reformat it.
- `manifest.invalid.json`: manifests that must be rejected, each with the reason.
- `manifest.serialize.json`: manifests to write. `manifest` has its files and keys out of order; a writer must produce exactly the text in `json`, with that sha256 and size, and `summary` holds the version record's fields for it.
- `api/`: one valid example of each request and response body in sections 4 to 6 of the spec, named `<service>.<route>.<request or response>.json`. Services are `gate`, `tools` (the instance API) and `site`.
- `data/flows.csv`: the file the valid manifest describes (sha256 `e3e73d564c354aaa75e011413297c2c9bcb5f8fcd1abfbd64a58c9d564e3fb89`).

Add cases here when a bug is found in either language, and hashing cases (BLAKE3, outboards) under `hashing/`.

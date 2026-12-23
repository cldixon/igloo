# Tests of the `igloo` command

`cargo test -p igloo-cli` runs the unit tests and `cli.rs`, which starts the real binary against
mock servers on this computer. It needs no network and no setup.

## Against a real stack on this computer

```sh
scripts/e2e-local.sh          # from the root of the repository
scripts/e2e-local.sh --more   # and then the tests in e2e.rs against the same stack
```

This builds the instance's pages, the debug `igloo` and the Python package, and starts a real
instance, an S3 server ([versitygw](https://github.com/versity/versitygw)) and an AT Protocol network
of two servers. It claims the instance as its owner would. Then it goes through a dataset's whole
life as an owner, a member, a stranger and someone without an account:

- publish a folder; `info`, `get`, `verify`, `cat` and `log`; publish again, where only the changed
  file may be sent;
- publish privately, share, load as the member, unshare, and check that the member and the stranger
  get the same refusal as for a dataset that does not exist;
- load both datasets into DuckDB from Python, and use the MCP server to read and to publish;
- mirror to another bucket, add it as a location, edit the description, and publish in place from
  the bucket.

It stops at the first thing that is not as expected, says what, and leaves nothing running. It needs
Bun, Node 22, Rust, `jq`, `versitygw` and [uv](https://docs.astral.sh/uv/). `IGLOO_E2E_PYTHON=0`
leaves out Python and `IGLOO_E2E_WEB=0` the pages. Steps that the instance is too old for are
reported as skipped.

`scripts/e2e-stack.ts` starts the stack, and `scripts/mcp-call.ts` is a small MCP client.

## Against any other stack

`e2e.rs` runs the same binary against a running instance, its bucket and an AT Protocol network. It
passes without doing anything unless `IGLOO_E2E=1`.

```sh
IGLOO_E2E=1 IGLOO_E2E_INSTANCE=… IGLOO_E2E_TOKEN=… IGLOO_E2E_OWNER=… \
  cargo test -p igloo-cli --test e2e -- --nocapture
```

It publishes datasets named `e2e-…` and leaves them there, so point it at throwaway accounts.

| Variable                                                   | Needed for        | Meaning                                                                              |
| ---------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------ |
| `IGLOO_E2E`                                                | everything        | `1` turns these tests on                                                             |
| `IGLOO_E2E_INSTANCE`                                       | everything        | The instance's origin, such as `http://127.0.0.1:8080`                               |
| `IGLOO_E2E_TOKEN`                                          | everything        | A publishing token (`igloo_pat_…`) for all datasets that may publish, share and read |
| `IGLOO_E2E_OWNER`                                          | everything        | The handle of the instance's owner                                                   |
| `IGLOO_E2E_MEMBER`, `IGLOO_E2E_MEMBER_PASSWORD`            | `private_dataset` | Another account and its own password (not an app password), on a PDS with Spaces     |
| `IGLOO_E2E_BUCKET`                                         | bucket and mirror | `s3://bucket`, or `s3://bucket/<IGLOO_S3_PREFIX>`: the instance's location root      |
| `IGLOO_E2E_S3_ENDPOINT`                                    | bucket and mirror | The bucket's S3 endpoint                                                             |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` | bucket and mirror | A key that may read and write the bucket                                             |
| `IGLOO_MAIN_SITE`                                          | `main_site`       | The main site's origin                                                               |

For a network on this computer, the binary also needs these. They are the client's ordinary
settings, and pass through the test:

| Variable                | Meaning                                                           |
| ----------------------- | ----------------------------------------------------------------- |
| `IGLOO_ALLOW_LOOPBACK`  | `1`, or records and links that point to this computer are refused |
| `IGLOO_PLC_URL`         | The local PLC directory                                           |
| `IGLOO_HANDLE_RESOLVER` | A server that answers `com.atproto.identity.resolveHandle`        |
| `NO_PROXY`              | `localhost,127.0.0.1` if `HTTPS_PROXY` or `HTTP_PROXY` is set     |

A test whose variables are missing says so and passes, except that `IGLOO_E2E=1` without the first
four fails.

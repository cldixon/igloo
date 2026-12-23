# Tests of the `igloo` command

`cargo test -p igloo-cli` runs the unit tests and `cli.rs`, which starts the real binary against
mock servers on this computer. It needs no network and no setup.

## Against a real stack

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

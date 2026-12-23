# AT Protocol crates for sign-in

What `igloo-core` should use when it gets sign-in. Public reads need none of this: resolving a
handle, a DID document, `getRecord` and `listRecords` are plain HTTPS in
`crates/igloo-core/src/identity.rs`, checked against the live network.

Looked at on 23 December 2026: `atrium-api` 0.27.0 and `atrium-oauth` 0.3.0, by reading their source
and compiling and running a probe. The probe builds a loopback client, and compiles (but does not
make) the calls `authorize`, `callback`, `restore` and `space.getDelegationToken` on the resulting
session. **No sign-in against a real PDS has been tried.**

| Need                           | `atrium-oauth` 0.3                                                                                                                                                                           | `atrium-api` 0.27                                                                                                                                                |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Loopback sign-in               | Yes. `AtprotoLocalhostClientMetadata` makes the `http://localhost?…` client id from a `http://127.0.0.1:<port>/…` redirect. The caller runs the small web server that receives the redirect. | No                                                                                                                                                               |
| PAR, PKCE, DPoP and its nonces | Yes, inside `authorize`, `callback` and the session                                                                                                                                          | No                                                                                                                                                               |
| Session storage                | `SessionStore` and `StateStore` traits; only an in-memory one is included. A `Session` holds the DPoP key and the tokens, and is `Serialize`.                                                | No                                                                                                                                                               |
| Refresh                        | Automatic, with a lock per account **within one process**                                                                                                                                    | No                                                                                                                                                               |
| Space methods                  | Through `atrium-api`: a session goes into `Agent::new`                                                                                                                                       | Generated types and calls for all of `com.atproto.space.*` and `com.atproto.memberspace.*`, including `getDelegationToken`, `getRecord` and `authorizeSpaceSync` |
| Space scopes                   | `KnownScope` has none; pass them as `Scope::Unknown("…")`                                                                                                                                    | No                                                                                                                                                               |

Things to know:

- The default HTTP client brings in reqwest 0.12 with native TLS, next to our reqwest 0.13 with
  rustls. Turn off `default-client` and implement `HttpClient` (ten lines) on our own client. The
  probe does this, and no native TLS is left in its dependency tree.
- `atrium-api` is large generated code. Turn off default features and use `agent`, which leaves out
  the Bluesky namespaces.
- Refresh tokens work once. The CLI, the MCP server and Python can run at the same time, so our
  `SessionStore` needs a lock between processes around a refresh, and should read the file again
  after taking it.
- Both are before 1.0 and break often, so keep their types out of `igloo-core`'s public API.

**Recommendation:** use `atrium-oauth` with `atrium-api` for signed-in calls only, behind the
existing `Session` trait: `delegation_token(&SpaceId)` is the only method private reads need. Put
the implementation behind a cargo feature, `sign-in`, with a file-based store (mode 0600) or the
system keychain. Keep the plain reads as they are. Before building on it, run one real loopback
sign-in with a Space scope against the test PDS from `experiments/spaces-gate`.

//! Signing in with a browser: AT Protocol OAuth as a loopback client.
//!
//! The browser is sent to the account's own server, and comes back to a small web server that
//! listens on `127.0.0.1` until then. `atrium-oauth` does the protocol (PAR, PKCE, DPoP); this file
//! gives it our HTTP client, identity lookups and storage.

use std::{fmt, sync::Arc, time::Duration};

use atrium_api::{
    agent::Agent,
    com::atproto::space::get_delegation_token,
    did_doc::DidDocument as AtriumDocument,
    types::string::{Did as AtriumDid, Handle as AtriumHandle},
    xrpc::{
        self, HttpClient,
        http::{Request, Response},
    },
};
use atrium_common::{resolver::Resolver, store::Store};
use atrium_oauth::{
    AtprotoLocalhostClientMetadata, AuthorizeOptions, CallbackOptions, CallbackParams, KnownScope,
    OAuthClient, OAuthClientConfig, OAuthResolverConfig, Scope,
    store::{session, state::MemoryStateStore},
};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use url::Url;

use super::{
    Account, AccountKind, Auth, CredentialStore, Shared, SignedIn, from_json, sign_in_again,
    to_json,
};
use crate::error::{Error, Result};
use crate::http::Http;
use crate::identity::{AtProto, resolve_handle};
use crate::name::{Did, Handle};
use crate::record::{READER_SCOPE, SpaceId};

type Boxed = Box<dyn std::error::Error + Send + Sync + 'static>;
type Client = OAuthClient<MemoryStateStore, Sessions, Dids, Handles, Transport>;

/// How long to wait for the person at the browser.
const PATIENCE: Duration = Duration::from_secs(10 * 60);

struct Transport(Http);

impl HttpClient for Transport {
    async fn send_http(&self, request: Request<Vec<u8>>) -> Result<Response<Vec<u8>>, Boxed> {
        Ok(self.0.raw(request).await?)
    }
}

struct Dids(Arc<dyn AtProto>);

impl Resolver for Dids {
    type Input = AtriumDid;
    type Output = AtriumDocument;
    type Error = atrium_identity::Error;

    async fn resolve(&self, did: &AtriumDid) -> Result<AtriumDocument, Self::Error> {
        let failed = |e: Error| atrium_identity::Error::Did(e.to_string());
        let did: Did = did.as_ref().parse().map_err(failed)?;
        let document = self.0.did_document(&did).await.map_err(failed)?;
        let services = document.service.into_iter().filter_map(|service| {
            Some(atrium_api::did_doc::Service {
                id: service.id,
                r#type: service.service_type,
                service_endpoint: service
                    .service_endpoint
                    .as_str()?
                    .trim_end_matches('/')
                    .into(),
            })
        });
        Ok(AtriumDocument {
            context: None,
            id: document.id,
            also_known_as: Some(document.also_known_as),
            verification_method: None,
            service: Some(services.collect()),
        })
    }
}

struct Handles(Arc<dyn AtProto>);

impl Resolver for Handles {
    type Input = AtriumHandle;
    type Output = AtriumDid;
    type Error = atrium_identity::Error;

    async fn resolve(&self, handle: &AtriumHandle) -> Result<AtriumDid, Self::Error> {
        let failed = |e: Error| atrium_identity::Error::AtIdentifier(e.to_string());
        let handle: Handle = handle.as_ref().parse().map_err(failed)?;
        let did = self.0.handle_to_did(&handle).await.map_err(failed)?;
        did.as_str()
            .parse()
            .map_err(|e: &str| atrium_identity::Error::Did(e.into()))
    }
}

/// Lets the OAuth client keep sessions in our store.
struct Sessions {
    store: CredentialStore,
    /// The address the browser came back to. It is part of the client's id, so refreshing works
    /// only with the same one.
    redirect: String,
    /// While signing in, sessions go here, until it is clear whose they are.
    fresh: Option<Fresh>,
}

type Fresh = Arc<tokio::sync::Mutex<Option<(AtriumDid, session::Session)>>>;

/// What is saved as the account's secret.
#[derive(Serialize, Deserialize)]
struct Saved {
    redirect: String,
    session: session::Session,
}

#[derive(Debug)]
struct StoreError(String);

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for StoreError {}
impl From<Error> for StoreError {
    fn from(error: Error) -> Self {
        Self(error.to_string())
    }
}

impl Store<AtriumDid, session::Session> for Sessions {
    type Error = StoreError;

    async fn get(&self, did: &AtriumDid) -> Result<Option<session::Session>, StoreError> {
        if let Some(fresh) = &self.fresh {
            let fresh = fresh.lock().await;
            let session = fresh.as_ref().filter(|(owner, _)| owner == did);
            return Ok(session.map(|(_, session)| session.clone()));
        }
        let did: Did = did.as_ref().parse()?;
        match self.store.account_secret(&did).await? {
            Some(secret) => Ok(Some(from_json::<Saved>(&secret)?.session)),
            None => Ok(None),
        }
    }

    async fn set(&self, did: AtriumDid, session: session::Session) -> Result<(), StoreError> {
        if let Some(fresh) = &self.fresh {
            *fresh.lock().await = Some((did, session));
            return Ok(());
        }
        let did: Did = did.as_ref().parse()?;
        let saved = Saved {
            redirect: self.redirect.clone(),
            session,
        };
        Ok(self.store.update_secret(&did, to_json(&saved)?).await?)
    }

    async fn del(&self, _: &AtriumDid) -> Result<(), StoreError> {
        // Forgetting is up to `Auth::logout`.
        Ok(())
    }

    async fn clear(&self) -> Result<(), StoreError> {
        Ok(())
    }
}

impl session::SessionStore for Sessions {}

fn scopes() -> Vec<Scope> {
    vec![
        Scope::Known(KnownScope::Atproto),
        Scope::Unknown(READER_SCOPE.into()),
    ]
}

fn client(auth: &Auth, redirect: &str, fresh: Option<Fresh>) -> Result<Client> {
    let config = OAuthClientConfig {
        client_metadata: AtprotoLocalhostClientMetadata {
            redirect_uris: Some(vec![redirect.into()]),
            scopes: Some(scopes()),
        },
        keys: None,
        state_store: MemoryStateStore::default(),
        session_store: Sessions {
            store: auth.store.clone(),
            redirect: redirect.into(),
            fresh,
        },
        resolver: OAuthResolverConfig {
            did_resolver: Dids(auth.atproto.clone()),
            handle_resolver: Handles(auth.atproto.clone()),
            authorization_server_metadata: Default::default(),
            protected_resource_metadata: Default::default(),
        },
        http_client: Transport(auth.http.clone()),
    };
    OAuthClient::new(config).map_err(failed)
}

fn failed(error: atrium_oauth::Error) -> Error {
    Error::SignIn(format!("could not sign in: {error}"))
}

/// A sign-in waiting for its person.
pub struct PendingLogin {
    auth: Auth,
    client: Client,
    fresh: Fresh,
    redirect: String,
    listener: TcpListener,
    handle: Handle,
    did: Did,
    pds: Url,
    url: String,
}

pub(super) async fn begin(auth: &Auth, handle: &Handle) -> Result<PendingLogin> {
    let (did, document) = resolve_handle(&*auth.atproto, handle).await?;
    let pds = document.pds().ok_or_else(|| Error::NoPds(did.clone()))?;
    auth.http.check(&pds)?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let redirect = format!(
        "http://127.0.0.1:{}/callback",
        listener.local_addr()?.port()
    );
    let fresh = Fresh::default();
    let client = client(auth, &redirect, Some(fresh.clone()))?;
    let options = AuthorizeOptions {
        scopes: scopes(),
        ..Default::default()
    };
    let url = client
        .authorize(handle.as_str(), options)
        .await
        .map_err(failed)?;
    // It is about to be opened in a browser, and came from a server.
    auth.http.follow(&url)?;
    Ok(PendingLogin {
        auth: auth.clone(),
        client,
        fresh,
        redirect,
        listener,
        handle: handle.clone(),
        did,
        pds,
        url,
    })
}

impl PendingLogin {
    /// The page to open in a browser on this computer.
    pub fn url(&self) -> &str {
        &self.url
    }

    /// Wait for the browser to come back, for at most ten minutes, and save the sign-in.
    pub async fn finish(self) -> Result<SignedIn> {
        let params = tokio::time::timeout(PATIENCE, wait_for_browser(&self.listener))
            .await
            .map_err(|_| Error::SignIn("nobody finished signing in within ten minutes".into()))??;
        self.client
            .callback(params, CallbackOptions::default())
            .await
            .map_err(failed)?;
        // The person at the browser may have chosen another account.
        let session = match self.fresh.lock().await.take() {
            Some((did, session)) if did.as_ref() == self.did.as_str() => session,
            _ => {
                return Err(Error::SignIn(format!(
                    "someone other than {} signed in; nothing was saved",
                    self.handle
                )));
            }
        };
        let saved = Saved {
            redirect: self.redirect,
            session,
        };
        let account = Account {
            did: self.did,
            handle: Some(self.handle),
            pds: self.pds.to_string(),
            kind: AccountKind::OAuth,
        };
        let kept = self
            .auth
            .store
            .save_account(account.clone(), &to_json(&saved)?)
            .await?;
        Ok(SignedIn {
            account,
            kept,
            app_password: false,
        })
    }
}

/// Take connections until one is the redirect. Browsers also ask for icons.
async fn wait_for_browser(listener: &TcpListener) -> Result<CallbackParams> {
    loop {
        let (mut stream, _) = listener.accept().await?;
        let request = tokio::time::timeout(Duration::from_secs(10), read_request(&mut stream));
        let Ok(Some(url)) = request.await else {
            continue;
        };
        if url.path() != "/callback" {
            answer(&mut stream, "404 Not Found", "").await;
            continue;
        }
        let find = |name| {
            let mut pairs = url.query_pairs();
            pairs
                .find(|(key, _)| key == name)
                .map(|(_, v)| v.into_owned())
        };
        if let Some(code) = find("code") {
            let text = "You are signed in to igloo. You can close this window.";
            answer(&mut stream, "200 OK", text).await;
            return Ok(CallbackParams {
                code,
                state: find("state"),
                iss: find("iss"),
            });
        }
        answer(
            &mut stream,
            "200 OK",
            "Signing in to igloo was cancelled. You can close this window.",
        )
        .await;
        let reason = find("error_description").or(find("error"));
        return Err(Error::SignIn(format!(
            "the account's server did not sign you in: {}",
            reason.unwrap_or_else(|| "it gave no reason".into())
        )));
    }
}

async fn read_request(stream: &mut TcpStream) -> Option<Url> {
    let mut request = Vec::new();
    let mut buffer = [0; 4096];
    while !request.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut buffer).await.ok()?;
        if n == 0 || request.len() > 64 * 1024 {
            return None;
        }
        request.extend_from_slice(&buffer[..n]);
    }
    let request = String::from_utf8_lossy(&request);
    let path = request.strip_prefix("GET ")?.split(' ').next()?;
    Url::parse("http://127.0.0.1").ok()?.join(path).ok()
}

async fn answer(stream: &mut TcpStream, status: &str, text: &str) {
    let page = format!(
        "<!doctype html><meta charset=utf-8><title>igloo</title>\
         <p style=\"font: 1.1rem system-ui; margin: 4rem\">{text}</p>"
    );
    let response = format!(
        "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\n\
         referrer-policy: no-referrer\r\nconnection: close\r\n\r\n{page}",
        page.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

pub(super) struct BrowserSession {
    pub(super) shared: Shared,
    /// Made once: it remembers the server's metadata.
    client: tokio::sync::OnceCell<Client>,
}

/// The client that a saved session belongs to.
async fn saved_client(auth: &Auth, account: &Account) -> Result<Client> {
    let secret = auth.store.account_secret(&account.did).await?;
    let saved: Saved = from_json(&secret.ok_or_else(|| sign_in_again(account))?)?;
    client(auth, &saved.redirect, None)
}

fn atrium_did(did: &Did) -> Result<AtriumDid> {
    did.as_str()
        .parse()
        .map_err(|e: &str| Error::SignIn(e.into()))
}

impl BrowserSession {
    pub fn new(auth: &Auth, account: Account) -> Result<Self> {
        Ok(Self {
            shared: Shared::new(auth, account)?,
            client: Default::default(),
        })
    }

    pub async fn token(&self, space: &SpaceId) -> Result<String> {
        let Shared { auth, account, .. } = &self.shared;
        // Held throughout: any call may refresh the tokens.
        let _lock = auth.store.lock_account(&account.did).await?;
        let client = self
            .client
            .get_or_try_init(|| saved_client(auth, account))
            .await?;
        let session = client
            .restore(&atrium_did(&account.did)?)
            .await
            .map_err(|error| {
                Error::SignIn(format!(
                    "could not use the sign-in of {}: {error}",
                    account.did
                ))
            })?;
        let parameters = get_delegation_token::ParametersData {
            space: space.to_string(),
        };
        let output = Agent::new(session)
            .api
            .com
            .atproto
            .space
            .get_delegation_token(parameters.into())
            .await;
        match output {
            Ok(output) => Ok(output.token.clone()),
            Err(xrpc::Error::XrpcResponse(refusal)) if refusal.status.as_u16() == 401 => {
                tracing::debug!(%refusal, "the session was refused");
                Err(sign_in_again(account))
            }
            Err(xrpc::Error::XrpcResponse(refusal)) if refusal.status.as_u16() == 501 => {
                Err(Error::Unsupported(format!(
                    "{} does not know AT Protocol Spaces, which private datasets need",
                    account.pds
                )))
            }
            Err(error) => Err(Error::SignIn(format!(
                "{} did not give out a token: {error}",
                account.pds
            ))),
        }
    }
}

pub(super) async fn end(auth: &Auth, account: &Account) -> Result<()> {
    let _lock = auth.store.lock_account(&account.did).await?;
    let client = saved_client(auth, account).await?;
    client
        .revoke(&atrium_did(&account.did)?)
        .await
        .map_err(failed)
}

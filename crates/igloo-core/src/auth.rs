//! Signing in: AT Protocol accounts, for reading private datasets, and instance tokens, for
//! publishing and sharing.
//!
//! ```no_run
//! # async fn example() -> igloo_core::Result<()> {
//! let auth = igloo_core::auth::Auth::from_env()?;
//! let mut client = igloo_core::Client::builder();
//! if let Some(session) = auth.session(None).await? {
//!     client = client.session(session);
//! }
//! # Ok(()) }
//! ```
//!
//! Secrets are kept in the system's keychain, or in a file only the user can read where there is
//! none (see [`CredentialStore`]). OAuth is done by `atrium-oauth`; its types stay in here.

use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::client::Client;
use crate::error::{Error, Result};
use crate::http::{Http, Refusal, RetryPolicy, fetchable, loopback_from_env, redact};
use crate::identity::{AtProto, HttpAtProto, IdentityConfig, Session, resolve_handle};
use crate::name::{Authority, Did, Handle};
use crate::publish::{InstanceClient, WhoAmI};
use crate::record::SpaceId;

mod oauth;
mod password;
mod store;

pub use oauth::PendingLogin;
pub use store::{Account, AccountKind, CredentialStore, Kept, SavedInstance};

/// Signs in and out, and finds saved sign-ins.
#[derive(Clone)]
pub struct Auth {
    store: CredentialStore,
    atproto: Arc<dyn AtProto>,
    http: Http,
}

/// Someone who just signed in.
#[derive(Debug, Clone)]
pub struct SignedIn {
    pub account: Account,
    /// Where the secret went.
    pub kept: Kept,
    /// An app password was used, which cannot read private datasets.
    pub app_password: bool,
}

impl Auth {
    /// The user's saved sign-ins, and identities looked up as `IGLOO_*` variables say.
    pub fn from_env() -> Result<Self> {
        Self::new(CredentialStore::from_env(), &IdentityConfig::from_env())
    }

    pub fn new(store: CredentialStore, identity: &IdentityConfig) -> Result<Self> {
        let http = Http::new(RetryPolicy::default(), 8, loopback_from_env())?;
        Ok(Self {
            store,
            atproto: Arc::new(HttpAtProto::with_http(identity, http.clone())?),
            http,
        })
    }

    pub fn store(&self) -> &CredentialStore {
        &self.store
    }

    /// Sign in with the account's own password, for computers without a browser. Refuses nothing,
    /// but says if it was an app password: those cannot read private datasets.
    pub async fn login_password(&self, handle: &Handle, password: &str) -> Result<SignedIn> {
        let (did, document) = resolve_handle(&*self.atproto, handle).await?;
        let pds = document.pds().ok_or_else(|| Error::NoPds(did.clone()))?;
        self.http.check(&pds)?;
        let tokens = password::create_session(&self.http, &pds, &did, password).await?;
        let app_password = tokens.is_app_password();
        let account = Account {
            did,
            handle: Some(handle.clone()),
            pds: pds.to_string(),
            kind: AccountKind::Password,
        };
        let kept = self
            .store
            .save_account(account.clone(), &to_json(&tokens)?)
            .await?;
        Ok(SignedIn {
            account,
            kept,
            app_password,
        })
    }

    /// Sign in with a browser. Open [`PendingLogin::url`], then wait for
    /// [`PendingLogin::finish`].
    pub async fn begin_oauth(&self, handle: &Handle) -> Result<PendingLogin> {
        oauth::begin(self, handle).await
    }

    /// Save a publishing token, after asking the instance whose it is.
    pub async fn login_instance(&self, url: &str, token: &str) -> Result<(WhoAmI, Kept)> {
        let instance = InstanceClient::new(url, token)?;
        let who = instance.whoami().await?;
        let saved = SavedInstance {
            url: instance.origin().origin().ascii_serialization(),
            owner: who.owner.clone(),
            handle: who.handle.clone(),
        };
        let kept = self.store.save_instance(saved, token.trim()).await?;
        Ok((who, kept))
    }

    /// A saved account's session: `who`, or the one that signed in last.
    pub async fn session(&self, who: Option<&Authority>) -> Result<Option<Arc<dyn Session>>> {
        let Some(account) = self.store.account(who).await? else {
            return Ok(None);
        };
        Ok(Some(match account.kind {
            AccountKind::Password => Arc::new(password::PasswordSession::new(self, account)?),
            AccountKind::OAuth => Arc::new(oauth::BrowserSession::new(self, account)?),
        }))
    }

    /// `client`, reading as `who`, or else as `IGLOO_ACCOUNT` says, or else as the account that
    /// signed in last, or as nobody.
    ///
    /// Published data needs no account. So a sign-in that cannot be used is only an error when the
    /// account was named; otherwise it is the second value, for a warning.
    pub async fn sign_in(
        &self,
        client: &Client,
        who: Option<&Authority>,
    ) -> Result<(Client, Option<Error>)> {
        let named = match who {
            Some(who) => Some(who.clone()),
            None => std::env::var("IGLOO_ACCOUNT")
                .ok()
                .filter(|account| !account.is_empty())
                .map(|account| account.parse())
                .transpose()?,
        };
        match (self.session(named.as_ref()).await, named) {
            (Ok(None), Some(who)) => Err(Error::SignIn(format!(
                "{who} is not signed in; run `igloo login {who}`"
            ))),
            (Ok(session), _) => Ok((client.with_session(session), None)),
            (Err(error), Some(_)) => Err(error),
            (Err(error), None) => Ok((client.clone(), Some(error))),
        }
    }

    /// The instance that publishes for `owner`, with the token to use there: the instance `named`
    /// by the user, or the one they logged in to. `token` is used instead of the saved one.
    ///
    /// The owner's public record is only good for telling the user where to log in. A token never
    /// goes to an address that was found there: whoever controls a record could collect tokens.
    pub async fn find_instance(
        &self,
        client: &Client,
        owner: &Authority,
        named: Option<&str>,
        token: Option<&str>,
    ) -> Result<InstanceClient> {
        let token = token.filter(|token| !token.is_empty());
        if let Some(url) = named.filter(|url| !url.is_empty()) {
            if let Some(token) = token {
                return InstanceClient::new(url, token);
            }
            let saved = self.instance(&FindInstance::Url(url.into())).await?;
            return saved.ok_or_else(|| Error::SignIn(how_to_log_in(url)));
        }
        let saved = self.store.instances().await?;
        let mut find = FindInstance::Owner(owner.clone());
        let mut found = saved.iter().find(|saved| find.matches(saved));
        if found.is_none() {
            // Handles change; the token was saved for the account.
            find = FindInstance::Owner(Authority::Did(client.identify(owner).await?));
            found = saved.iter().find(|saved| find.matches(saved));
        }
        if let Some(found) = found {
            return match token {
                Some(token) => InstanceClient::new(&found.url, token),
                None => {
                    let token = self.store.instance_token(&found.url).await?;
                    InstanceClient::new(&found.url, &token)
                }
            };
        }
        let instances = client.instances(owner).await?;
        Err(Error::SignIn(match (instances.first(), token) {
            (None, _) => format!(
                "{owner} has no instance on record; give its address with --instance or \
                 IGLOO_INSTANCE"
            ),
            (Some(first), None) => format!(
                "you are not logged in to {owner}'s instance. {}",
                how_to_log_in(&first.url)
            ),
            (Some(first), Some(_)) => format!(
                "say which instance the token is for, with --instance or IGLOO_INSTANCE. {owner}'s \
                 public record names {}, but a token is not sent to an address found there",
                first.url
            ),
        }))
    }

    /// The saved token for an owner's instance, or for the instance at `url`.
    pub async fn instance(&self, find: &FindInstance) -> Result<Option<InstanceClient>> {
        let saved = self.store.instances().await?;
        let Some(saved) = saved.into_iter().find(|saved| find.matches(saved)) else {
            return Ok(None);
        };
        let token = self.store.instance_token(&saved.url).await?;
        InstanceClient::new(&saved.url, &token).map(Some)
    }

    /// Forget an account, and tell its server, if it can be reached.
    pub async fn logout(&self, account: &Account) -> Result<()> {
        let ended = match account.kind {
            AccountKind::Password => password::end(self, account).await,
            AccountKind::OAuth => oauth::end(self, account).await,
        };
        if let Err(error) = ended {
            tracing::debug!(%error, "could not end the session at the server");
        }
        self.store.remove_account(&account.did).await
    }
}

/// Which saved instance is wanted.
#[derive(Debug, Clone)]
pub enum FindInstance {
    Url(String),
    Owner(Authority),
}

impl FindInstance {
    pub fn matches(&self, saved: &SavedInstance) -> bool {
        match self {
            Self::Url(url) => {
                fetchable(url).is_ok_and(|url| url.origin().ascii_serialization() == saved.url)
            }
            Self::Owner(Authority::Did(did)) => *did == saved.owner,
            Self::Owner(Authority::Handle(handle)) => saved.handle.as_ref() == Some(handle),
        }
    }
}

fn how_to_log_in(url: &str) -> String {
    format!(
        "There is no saved token for {url}: make one in the instance's console, then run `igloo \
         login --instance {url} --token-stdin`"
    )
}

fn to_json(value: &impl Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|e| Error::SignIn(format!("could not save: {e}")))
}

fn from_json<T: for<'de> Deserialize<'de>>(secret: &str) -> Result<T> {
    serde_json::from_str(secret)
        .map_err(|_| Error::SignIn("the saved sign-in is damaged; sign in again".into()))
}

/// Turn a PDS's refusal into something to act on.
fn refused(url: &Url, refusal: Refusal) -> Error {
    let (code, message) = match refusal.error {
        Some(error) => (error.error, error.message),
        None => (String::new(), "it did not say why".into()),
    };
    let url = redact(url);
    match (refusal.status, code.as_str()) {
        (_, "MethodNotImplemented") | (501, _) => Error::Unsupported(format!(
            "{url} does not know AT Protocol Spaces, which private datasets need; the account's \
             server has to be updated"
        )),
        (_, "ExpiredToken" | "InvalidToken" | "AuthMissing") | (401, _) => {
            Error::Unauthorized { url, message }
        }
        (403, _) => Error::Forbidden { url, message },
        (status, code) => Error::Http {
            url,
            status,
            message: Some(format!("{code}: {message}")),
        },
    }
}

const DELEGATION: &str = "com.atproto.space.getDelegationToken";

/// The account of a saved session, for `Session` implementations.
struct Shared {
    auth: Auth,
    account: Account,
    pds: Url,
}

impl Shared {
    fn new(auth: &Auth, account: Account) -> Result<Self> {
        let pds = auth.http.follow(&account.pds)?;
        Ok(Self {
            auth: auth.clone(),
            account,
            pds,
        })
    }
}

/// Ends with what to do about it.
fn sign_in_again(account: &Account) -> Error {
    let name = account
        .handle
        .as_ref()
        .map_or(account.did.to_string(), ToString::to_string);
    Error::SignIn(format!(
        "the sign-in of {name} has ended; run `igloo login {name}` again"
    ))
}

#[async_trait]
impl Session for password::PasswordSession {
    fn did(&self) -> &Did {
        &self.shared.account.did
    }
    async fn delegation_token(&self, space: &SpaceId) -> Result<String> {
        self.token(space).await
    }
}

#[async_trait]
impl Session for oauth::BrowserSession {
    fn did(&self) -> &Did {
        &self.shared.account.did
    }
    async fn delegation_token(&self, space: &SpaceId) -> Result<String> {
        self.token(space).await
    }
}

//! Sessions made with a password.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use super::{Account, Auth, DELEGATION, Shared, from_json, refused, sign_in_again, to_json};
use crate::error::{Error, Result};
use crate::http::{Http, join};
use crate::name::Did;
use crate::record::SpaceId;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Tokens {
    access_jwt: String,
    refresh_jwt: String,
}

impl Tokens {
    pub fn is_app_password(&self) -> bool {
        // Read, not verified: it only decides whether to show a warning.
        let scope = || {
            let payload = self.access_jwt.split('.').nth(1)?;
            let payload = URL_SAFE_NO_PAD.decode(payload).ok()?;
            let claims: Value = serde_json::from_slice(&payload).ok()?;
            Some(claims["scope"].as_str()?.contains("appPass"))
        };
        scope().unwrap_or(false)
    }
}

pub(super) async fn create_session(
    http: &Http,
    pds: &Url,
    did: &Did,
    password: &str,
) -> Result<Tokens> {
    #[derive(Deserialize)]
    struct Created {
        did: Did,
        #[serde(flatten)]
        tokens: Tokens,
    }
    let url = join(pds, "xrpc/com.atproto.server.createSession");
    let body = json!({ "identifier": did, "password": password });
    let created: Created = http
        .api(Method::POST, &url, None, Some(&body))
        .await?
        .map_err(|refusal| {
            let code = refusal.error.as_ref().map(|e| e.error.as_str());
            if code == Some("AuthFactorTokenRequired") {
                return Error::SignIn(
                    "this account needs a code sent by email to sign in; sign in with a browser \
                     instead (igloo login <handle>)"
                        .into(),
                );
            }
            match refused(&url, refusal) {
                Error::Unauthorized { message, .. } => Error::SignIn(message),
                other => other,
            }
        })?;
    if created.did != *did {
        return Err(Error::SignIn(format!(
            "the server signed in {} instead of {did}",
            created.did
        )));
    }
    Ok(created.tokens)
}

pub(super) struct PasswordSession {
    pub(super) shared: Shared,
}

impl PasswordSession {
    pub fn new(auth: &Auth, account: Account) -> Result<Self> {
        Ok(Self {
            shared: Shared::new(auth, account)?,
        })
    }

    async fn saved(&self) -> Result<Tokens> {
        let Shared { auth, account, .. } = &self.shared;
        let secret = auth.store.account_secret(&account.did).await?;
        from_json(&secret.ok_or_else(|| sign_in_again(account))?)
    }

    pub async fn token(&self, space: &SpaceId) -> Result<String> {
        let tokens = self.saved().await?;
        match self.ask(&tokens, space).await {
            Err(Error::Unauthorized { .. }) => {
                let tokens = self.refresh(&tokens).await?;
                self.ask(&tokens, space).await
            }
            result => result,
        }
    }

    async fn ask(&self, tokens: &Tokens, space: &SpaceId) -> Result<String> {
        #[derive(Deserialize)]
        struct Output {
            token: String,
        }
        let mut url = join(&self.shared.pds, &format!("xrpc/{DELEGATION}"));
        url.query_pairs_mut()
            .append_pair("space", &space.to_string());
        let bearer = format!("Bearer {}", tokens.access_jwt);
        let output: Output = self
            .shared
            .auth
            .http
            .api(Method::GET, &url, Some(&bearer), None::<&()>)
            .await?
            .map_err(|refusal| refused(&url, refusal))?;
        Ok(output.token)
    }

    /// Get new tokens, unless another process did while we waited for our turn.
    async fn refresh(&self, old: &Tokens) -> Result<Tokens> {
        let Shared { auth, account, pds } = &self.shared;
        let _lock = auth.store.lock_account(&account.did).await?;
        let saved = self.saved().await?;
        if saved.access_jwt != old.access_jwt {
            return Ok(saved);
        }
        let url = join(pds, "xrpc/com.atproto.server.refreshSession");
        let bearer = format!("Bearer {}", saved.refresh_jwt);
        let tokens: Tokens = auth
            .http
            .api(Method::POST, &url, Some(&bearer), None::<&()>)
            .await?
            .map_err(|refusal| match refused(&url, refusal) {
                Error::Unauthorized { .. } => sign_in_again(account),
                other => other,
            })?;
        auth.store
            .update_secret(&account.did, to_json(&tokens)?)
            .await?;
        Ok(tokens)
    }
}

pub(super) async fn end(auth: &Auth, account: &Account) -> Result<()> {
    let session = PasswordSession::new(auth, account.clone())?;
    let tokens = session.saved().await?;
    let url = join(&session.shared.pds, "xrpc/com.atproto.server.deleteSession");
    let bearer = format!("Bearer {}", tokens.refresh_jwt);
    auth.http.post_empty(&url, &bearer).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_app_passwords() {
        let tokens = |scope: &str| Tokens {
            access_jwt: format!(
                "x.{}.y",
                URL_SAFE_NO_PAD.encode(json!({ "scope": scope }).to_string())
            ),
            refresh_jwt: String::new(),
        };
        assert!(tokens("com.atproto.appPass").is_app_password());
        assert!(tokens("com.atproto.appPassPrivileged").is_app_password());
        assert!(!tokens("com.atproto.access").is_app_password());
    }
}

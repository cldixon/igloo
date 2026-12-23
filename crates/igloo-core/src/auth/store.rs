//! Where sign-ins are kept.

use std::{
    fs::File,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::hash::{Sha256, blocking};
use crate::name::{Authority, Did, Handle};
use crate::private_file::write_private;

const SERVICE: &str = "igloo";

/// Saved sign-ins: a small file in the configuration directory (`IGLOO_CONFIG_DIR`, or `igloo` in
/// the platform's place for settings), with the secrets in the system's keychain.
///
/// Without a keychain, as on most servers, or with `IGLOO_KEYCHAIN=0`, the secrets are in the file
/// too. Only its owner can read it, but they are not encrypted.
#[derive(Debug, Clone)]
pub struct CredentialStore {
    dir: PathBuf,
    keychain: bool,
}

/// Where a secret went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kept {
    Keychain,
    /// In this file, unencrypted, with permission 0600.
    File(PathBuf),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountKind {
    Password,
    OAuth,
}

/// An account that signed in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    pub did: Did,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<Handle>,
    pub pds: String,
    pub kind: AccountKind,
}

/// An instance there is a publishing token for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedInstance {
    /// Its origin.
    pub url: String,
    pub owner: Did,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<Handle>,
}

#[derive(Default, Serialize, Deserialize)]
struct Contents {
    /// Newest sign-in first.
    #[serde(default)]
    accounts: Vec<Entry<Account>>,
    #[serde(default)]
    instances: Vec<Entry<SavedInstance>>,
}

#[derive(Serialize, Deserialize)]
struct Entry<T> {
    #[serde(flatten)]
    value: T,
    /// Absent when it is in the keychain.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secret: Option<String>,
}

fn account_key(did: &Did) -> String {
    format!("account:{did}")
}

fn instance_key(url: &str) -> String {
    format!("instance:{url}")
}

impl CredentialStore {
    /// A store in `dir`, using the keychain or not.
    pub fn new(dir: impl Into<PathBuf>, keychain: bool) -> Self {
        Self {
            dir: dir.into(),
            keychain,
        }
    }

    pub fn from_env() -> Self {
        let dir = match std::env::var_os("IGLOO_CONFIG_DIR").filter(|dir| !dir.is_empty()) {
            Some(dir) => dir.into(),
            None => dirs::config_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join("igloo"),
        };
        let off =
            std::env::var("IGLOO_KEYCHAIN").is_ok_and(|v| matches!(&*v, "0" | "off" | "false"));
        Self::new(dir, !off)
    }

    /// The file that lists the sign-ins.
    pub fn path(&self) -> PathBuf {
        self.dir.join("credentials.json")
    }

    fn read(&self) -> Result<Contents> {
        match std::fs::read(self.path()) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| {
                Error::SignIn(format!(
                    "{} is damaged ({e}); delete it and sign in again",
                    self.path().display()
                ))
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Contents::default()),
            Err(e) => Err(e.into()),
        }
    }

    /// Read, change and write, with other processes kept out.
    async fn change<T: Send + 'static>(
        &self,
        change: impl FnOnce(&Self, &mut Contents) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let store = self.clone();
        blocking(move || {
            let _lock = lock(&store.dir, "credentials.lock")?;
            let mut contents = store.read()?;
            let result = change(&store, &mut contents)?;
            let json =
                serde_json::to_vec_pretty(&contents).map_err(|e| Error::SignIn(e.to_string()))?;
            write_private(&store.path(), &json)?;
            Ok(result)
        })
        .await
    }

    async fn contents(&self) -> Result<Contents> {
        let store = self.clone();
        blocking(move || store.read()).await
    }

    /// Put a secret in the keychain, or return it for the file.
    fn keep(&self, key: &str, secret: &str) -> (Option<String>, Kept) {
        if self.keychain {
            match keyring::Entry::new(SERVICE, key).and_then(|entry| {
                entry.set_password(secret)?;
                // Some keychains accept anything and keep nothing.
                entry.get_password()
            }) {
                Ok(kept) if kept == secret => return (None, Kept::Keychain),
                Ok(_) => tracing::debug!("the keychain did not keep the secret"),
                Err(error) => tracing::debug!(%error, "no usable keychain"),
            }
        }
        (Some(secret.into()), Kept::File(self.path()))
    }

    async fn secret(&self, key: String, inline: Option<String>) -> Result<String> {
        if let Some(secret) = inline {
            return Ok(secret);
        }
        blocking(move || {
            keyring::Entry::new(SERVICE, &key)
                .and_then(|entry| entry.get_password())
                .map_err(|e| {
                    Error::SignIn(format!(
                        "could not read the sign-in from the system's keychain: {e}"
                    ))
                })
        })
        .await
    }

    fn drop_secret(&self, key: &str) {
        if self.keychain
            && let Ok(entry) = keyring::Entry::new(SERVICE, key)
        {
            let _ = entry.delete_credential();
        }
    }

    /// Everyone signed in, the latest first.
    pub async fn accounts(&self) -> Result<Vec<Account>> {
        let contents = self.contents().await?;
        Ok(contents.accounts.into_iter().map(|e| e.value).collect())
    }

    /// One account, or the latest.
    pub async fn account(&self, who: Option<&Authority>) -> Result<Option<Account>> {
        let accounts = self.accounts().await?;
        Ok(accounts.into_iter().find(|account| match who {
            None => true,
            Some(Authority::Did(did)) => *did == account.did,
            Some(Authority::Handle(handle)) => account.handle.as_ref() == Some(handle),
        }))
    }

    pub async fn instances(&self) -> Result<Vec<SavedInstance>> {
        let contents = self.contents().await?;
        Ok(contents.instances.into_iter().map(|e| e.value).collect())
    }

    /// Save an account and make it the current one.
    pub(super) async fn save_account(&self, account: Account, secret: &str) -> Result<Kept> {
        let secret = secret.to_owned();
        self.change(move |store, contents| {
            let (secret, kept) = store.keep(&account_key(&account.did), &secret);
            contents.accounts.retain(|e| e.value.did != account.did);
            contents.accounts.insert(
                0,
                Entry {
                    value: account,
                    secret,
                },
            );
            Ok(kept)
        })
        .await
    }

    /// Replace the secret of an account that is still signed in, without changing which is current.
    pub(super) async fn update_secret(&self, did: &Did, secret: String) -> Result<()> {
        let did = did.clone();
        self.change(move |_, contents| {
            let Some(entry) = contents.accounts.iter_mut().find(|e| e.value.did == did) else {
                return Err(Error::SignIn(format!("{did} is not signed in any more")));
            };
            // Stay where it was, so that a keychain that is locked for a moment does not make a
            // secret move to the file.
            if entry.secret.is_some() {
                entry.secret = Some(secret);
                return Ok(());
            }
            keyring::Entry::new(SERVICE, &account_key(&did))
                .and_then(|entry| entry.set_password(&secret))
                .map_err(|e| Error::SignIn(format!("could not update the system's keychain: {e}")))
        })
        .await
    }

    pub(super) async fn account_secret(&self, did: &Did) -> Result<Option<String>> {
        let contents = self.contents().await?;
        match contents.accounts.into_iter().find(|e| e.value.did == *did) {
            Some(entry) => self.secret(account_key(did), entry.secret).await.map(Some),
            None => Ok(None),
        }
    }

    pub(super) async fn instance_token(&self, url: &str) -> Result<String> {
        let contents = self.contents().await?;
        let entry = contents.instances.into_iter().find(|e| e.value.url == url);
        let entry = entry.ok_or_else(|| Error::SignIn(format!("there is no token for {url}")))?;
        self.secret(instance_key(url), entry.secret).await
    }

    pub(super) async fn save_instance(&self, saved: SavedInstance, token: &str) -> Result<Kept> {
        let token = token.to_owned();
        self.change(move |store, contents| {
            let (secret, kept) = store.keep(&instance_key(&saved.url), &token);
            contents.instances.retain(|e| e.value.url != saved.url);
            contents.instances.insert(
                0,
                Entry {
                    value: saved,
                    secret,
                },
            );
            Ok(kept)
        })
        .await
    }

    pub async fn remove_account(&self, did: &Did) -> Result<()> {
        let did = did.clone();
        self.change(move |store, contents| {
            store.drop_secret(&account_key(&did));
            contents.accounts.retain(|e| e.value.did != did);
            Ok(())
        })
        .await
    }

    /// Forget an instance's token. It stays valid until it is revoked in the instance's console.
    pub async fn remove_instance(&self, url: &str) -> Result<()> {
        let url = url.to_owned();
        self.change(move |store, contents| {
            store.drop_secret(&instance_key(&url));
            contents.instances.retain(|e| e.value.url != url);
            Ok(())
        })
        .await
    }

    /// Keep other processes from using an account until the lock is dropped. Refresh tokens work
    /// once, so two of them refreshing at the same time would end the session.
    pub(super) async fn lock_account(&self, did: &Did) -> Result<Lock> {
        let name = format!(
            "session-{}.lock",
            &Sha256::of(did.as_str().as_bytes()).to_string()[..16]
        );
        let dir = self.dir.clone();
        blocking(move || lock(&dir, &name)).await
    }
}

/// Released when dropped, or when the process ends however it ends.
pub(super) struct Lock(#[allow(dead_code)] File);

fn lock(dir: &Path, name: &str) -> Result<Lock> {
    std::fs::create_dir_all(dir)?;
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(name))?;
    file.lock()?;
    Ok(Lock(file))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(did: &str, handle: &str) -> Account {
        Account {
            did: did.parse().unwrap(),
            handle: Some(handle.parse().unwrap()),
            pds: "https://pds.example.com".into(),
            kind: AccountKind::Password,
        }
    }

    #[tokio::test]
    async fn keeps_sign_ins_in_a_private_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = CredentialStore::new(dir.path().join("new"), false);
        assert!(store.accounts().await.unwrap().is_empty());
        let (a, b) = (
            account("did:web:a.com", "a.com"),
            account("did:web:b.com", "b.com"),
        );
        let kept = store.save_account(a.clone(), "one").await.unwrap();
        assert_eq!(kept, Kept::File(store.path()));
        store.save_account(b.clone(), "two").await.unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(store.path())
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        assert_eq!(store.account(None).await.unwrap(), Some(b.clone()));
        let who = Authority::Handle("a.com".parse().unwrap());
        assert_eq!(store.account(Some(&who)).await.unwrap(), Some(a.clone()));
        store.update_secret(&a.did, "three".into()).await.unwrap();
        assert_eq!(
            store.account(None).await.unwrap(),
            Some(b.clone()),
            "still the latest"
        );
        assert_eq!(
            store.account_secret(&a.did).await.unwrap().unwrap(),
            "three"
        );

        let saved = SavedInstance {
            url: "https://data.a.com".into(),
            owner: a.did.clone(),
            handle: None,
        };
        store.save_instance(saved, "igloo_pat_x").await.unwrap();
        assert_eq!(
            store.instance_token("https://data.a.com").await.unwrap(),
            "igloo_pat_x"
        );
        store.remove_instance("https://data.a.com").await.unwrap();
        assert!(store.instance_token("https://data.a.com").await.is_err());
        store.remove_account(&a.did).await.unwrap();
        assert!(store.account_secret(&a.did).await.unwrap().is_none());
        assert!(store.update_secret(&a.did, "x".into()).await.is_err());
    }

    #[tokio::test]
    async fn a_lock_keeps_others_waiting() {
        let dir = tempfile::tempdir().unwrap();
        let store = CredentialStore::new(dir.path(), false);
        let did: Did = "did:web:a.com".parse().unwrap();
        let first = store.lock_account(&did).await.unwrap();
        let waiting = tokio::spawn({
            let (store, did) = (store.clone(), did.clone());
            async move { store.lock_account(&did).await.map(drop) }
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!waiting.is_finished());
        drop(first);
        waiting.await.unwrap().unwrap();
    }
}

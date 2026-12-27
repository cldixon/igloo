//! Where tokens are kept, one per instance.

use std::{fs, io::Write, path::PathBuf};

use serde::{Deserialize, Serialize};

use crate::{
    error::{Error, Result},
    name::Address,
};

const SERVICE: &str = "igloo";

/// A secret that lets its holder in. Cannot be printed by accident.
#[derive(Clone, PartialEq, Eq)]
pub struct Token(String);

impl Token {
    /// Checks only that it can be sent at all.
    pub fn new(token: impl Into<String>) -> Result<Self> {
        let token = token.into().trim().to_owned();
        if token.is_empty() || token.contains(|c: char| !c.is_ascii_graphic()) {
            return Err(Error::SignIn("that is not a token".into()));
        }
        Ok(Self(token))
    }

    pub(crate) fn secret(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Token(…)")
    }
}

/// Saved sign-ins: a small file in the configuration directory (`IGLOO_CONFIG_DIR`, or `igloo` in
/// the platform's place for settings), with the tokens in the system's keychain.
///
/// Without a keychain, as on most servers, or with `IGLOO_KEYCHAIN=0`, the tokens are in the file
/// too. Only its owner can read it, but they are not encrypted.
#[derive(Debug, Clone)]
pub struct SignIns {
    dir: PathBuf,
    keychain: bool,
}

/// Where a token went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kept {
    Keychain,
    /// In this file, unencrypted, with permission 0600.
    File(PathBuf),
}

#[derive(Default, Serialize, Deserialize)]
struct Contents {
    /// Newest first. The first is the default.
    #[serde(default)]
    instances: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    url: String,
    /// Absent when it is in the keychain.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token: Option<String>,
}

impl SignIns {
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

    fn path(&self) -> PathBuf {
        self.dir.join("sign-ins.json")
    }

    fn read(&self) -> Result<Contents> {
        match fs::read(self.path()) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| {
                Error::SignIn(format!(
                    "{} is damaged ({e}); delete it and sign in again",
                    self.path().display()
                ))
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Contents::default()),
            Err(e) => Err(Error::file(&self.path(), e)),
        }
    }

    /// Read, change and write, with other processes kept out.
    async fn change<T: Send + 'static>(
        &self,
        change: impl FnOnce(&Self, &mut Contents) -> T + Send + 'static,
    ) -> Result<T> {
        let store = self.clone();
        blocking(move || {
            fs::create_dir_all(&store.dir).map_err(|e| Error::file(&store.dir, e))?;
            // Released when it is closed.
            let lock = fs::File::create(store.dir.join("sign-ins.lock"))?;
            lock.lock()?;
            let mut contents = store.read()?;
            let result = change(&store, &mut contents);
            let json = serde_json::to_vec_pretty(&contents).map_err(std::io::Error::other)?;
            // Temporary files are made with mode 0600.
            let mut file = tempfile::NamedTempFile::new_in(&store.dir)?;
            file.write_all(&json)?;
            file.persist(store.path()).map_err(|e| e.error)?;
            Ok(result)
        })
        .await
    }

    /// Put a token in the keychain, or say that it must go in the file.
    fn keep(&self, url: &str, token: &str) -> bool {
        self.keychain
            && keyring::Entry::new(SERVICE, url)
                .and_then(|entry| {
                    entry.set_password(token)?;
                    // Some keychains accept anything and keep nothing.
                    entry.get_password()
                })
                .is_ok_and(|kept| kept == token)
    }

    /// Everywhere there is a sign-in for, the default first.
    pub async fn instances(&self) -> Result<Vec<Address>> {
        let store = self.clone();
        let contents = blocking(move || store.read()).await?;
        contents.instances.iter().map(|e| e.url.parse()).collect()
    }

    /// The token for an instance. It must be sent nowhere else.
    pub async fn token(&self, instance: &Address) -> Result<Option<Token>> {
        let store = self.clone();
        let url = instance.origin();
        blocking(move || {
            let contents = store.read()?;
            let Some(entry) = contents.instances.into_iter().find(|e| e.url == url) else {
                return Ok(None);
            };
            let token = match entry.token {
                Some(token) => token,
                None => keyring::Entry::new(SERVICE, &url)
                    .and_then(|entry| entry.get_password())
                    .map_err(|e| {
                        Error::SignIn(format!(
                            "could not read the sign-in from the system's keychain ({e}); unlock \
                             it, or sign in again"
                        ))
                    })?,
            };
            Token::new(token).map(Some)
        })
        .await
    }

    /// Save a token, and make its instance the default.
    pub async fn save(&self, instance: &Address, token: &Token) -> Result<Kept> {
        let (url, token) = (instance.origin(), token.0.clone());
        self.change(move |store, contents| {
            let in_keychain = store.keep(&url, &token);
            contents.instances.retain(|e| e.url != url);
            let token = (!in_keychain).then_some(token);
            contents.instances.insert(0, Entry { url, token });
            if in_keychain {
                Kept::Keychain
            } else {
                Kept::File(store.path())
            }
        })
        .await
    }

    /// Forget a token. Says whether there was one.
    pub async fn remove(&self, instance: &Address) -> Result<bool> {
        let url = instance.origin();
        self.change(move |store, contents| {
            let before = contents.instances.len();
            contents.instances.retain(|e| e.url != url);
            if store.keychain
                && let Ok(entry) = keyring::Entry::new(SERVICE, &url)
            {
                let _ = entry.delete_credential();
            }
            contents.instances.len() < before
        })
        .await
    }
}

/// Run something that waits for the disk or the keychain on a thread for that.
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    match tokio::task::spawn_blocking(work).await {
        Ok(result) => result,
        Err(error) => match error.try_into_panic() {
            Ok(panic) => std::panic::resume_unwind(panic),
            Err(error) => Err(std::io::Error::other(error).into()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn keeps_tokens_in_a_private_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = SignIns::new(dir.path().join("new"), false);
        assert!(store.instances().await.unwrap().is_empty());
        let a: Address = "a.example.com".parse().unwrap();
        let b: Address = "localhost:1".parse().unwrap();
        let token = |text: &str| Token::new(text).unwrap();
        let kept = store.save(&a, &token("igloo_a")).await.unwrap();
        assert_eq!(kept, Kept::File(store.path()));
        store.save(&b, &token("igloo_b")).await.unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(store.path()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert_eq!(store.instances().await.unwrap(), [b.clone(), a.clone()]);
        assert_eq!(store.token(&a).await.unwrap(), Some(token("igloo_a")));
        store.save(&a, &token("igloo_c")).await.unwrap();
        assert_eq!(store.instances().await.unwrap(), [a.clone(), b.clone()]);
        assert_eq!(store.token(&a).await.unwrap(), Some(token("igloo_c")));
        assert!(store.remove(&a).await.unwrap());
        assert!(!store.remove(&a).await.unwrap());
        assert_eq!(store.token(&a).await.unwrap(), None);
        assert_eq!(format!("{:?}", token("igloo_b")), "Token(…)");
        assert!(Token::new("two words").is_err() && Token::new("").is_err());
    }
}

//! What commands share: who is signed in, and how to find an owner's instance.

use anyhow::{Context as _, Result, bail};
use igloo_core::{
    Client, Name, Ref,
    auth::{Auth, FindInstance},
    name::Authority,
    publish::{InstanceClient, WhoAmI},
};

use crate::cli::{Global, InstanceArgs};
use crate::output::note;

pub struct Context {
    pub json: bool,
    pub auth: Auth,
    account: Option<Authority>,
}

impl Context {
    pub fn new(global: Global) -> Result<Self> {
        Ok(Self {
            json: global.json,
            auth: Auth::from_env()?,
            account: global.account,
        })
    }

    /// A client that reads as the signed-in account, if there is one.
    pub async fn client(&self) -> Result<Client> {
        self.client_with(true).await
    }

    /// `keep` leaves copies of downloaded files in the cache.
    pub async fn client_with(&self, keep: bool) -> Result<Client> {
        let mut builder = Client::builder().cache_downloads(keep);
        match self.auth.session(self.account.as_ref()).await {
            Ok(Some(session)) => builder = builder.session(session),
            Ok(None) => {
                if let Some(account) = &self.account {
                    bail!("{account} is not signed in; run `igloo login {account}`");
                }
            }
            Err(error) if self.account.is_some() => return Err(error.into()),
            // Published data needs no account, so a broken sign-in must not get in its way.
            Err(error) => note(format!("Going on without your account: {error}")),
        }
        Ok(builder.build()?)
    }

    /// The instance that publishes for an owner: the one named on the command line, or the one
    /// logged in to, or the one the owner's public record names.
    pub async fn instance(
        &self,
        client: &Client,
        owner: &Authority,
        args: &InstanceArgs,
    ) -> Result<InstanceClient> {
        let given = args.token.as_deref().filter(|token| !token.is_empty());
        let named = args.instance.as_deref().filter(|url| !url.is_empty());
        if let Some(url) = named {
            return match given {
                Some(token) => Ok(InstanceClient::new(url, token)?),
                None => self.saved(FindInstance::Url(url.into())).await?.with_context(|| {
                    format!(
                        "there is no saved token for {url}; make one in the instance's console, \
                         then run `igloo login --instance {url} --token-stdin`"
                    )
                }),
            };
        }
        if given.is_none() {
            if let Some(found) = self.saved(FindInstance::Owner(owner.clone())).await? {
                return Ok(found);
            }
            // Handles change; the token was saved for the account.
            let did = client.identify(owner).await?;
            if let Some(found) = self.saved(FindInstance::Owner(Authority::Did(did))).await? {
                return Ok(found);
            }
        }
        let instances = client.instances(owner).await?;
        let Some(first) = instances.first() else {
            bail!("{owner} has no instance on record; give its address with --instance");
        };
        match given {
            Some(token) if instances.len() == 1 => Ok(InstanceClient::new(&first.url, token)?),
            // A token is a secret of one instance. Do not try it on several.
            Some(_) => bail!(
                "{owner} has {} instances; say which one the token is for with --instance: {}",
                instances.len(),
                instances
                    .iter()
                    .map(|i| i.url.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            None => bail!(
                "you are not logged in to {owner}'s instance; make a token in its console, then \
                 run `igloo login --instance {} --token-stdin`",
                first.url
            ),
        }
    }

    async fn saved(&self, find: FindInstance) -> Result<Option<InstanceClient>> {
        Ok(self.auth.instance(&find).await?)
    }
}

/// Fail when a token belongs to someone else than the name says.
pub async fn check_owner(client: &Client, name: &Name, who: &WhoAmI) -> Result<()> {
    let same = match &name.authority {
        Authority::Did(did) => *did == who.owner,
        Authority::Handle(handle) if who.handle.as_ref() == Some(handle) => true,
        authority => client.identify(authority).await? == who.owner,
    };
    if !same {
        let owner = who
            .handle
            .as_ref()
            .map_or(who.owner.as_str(), |h| h.as_str());
        bail!("this instance belongs to {owner}, so it cannot change {name}");
    }
    Ok(())
}

/// For commands about a dataset rather than one of its versions.
pub fn no_version(name: &Name) -> Result<()> {
    if name.reference != Ref::Latest {
        bail!(
            "give the dataset without a version: {}/{}",
            name.authority,
            name.dataset
        );
    }
    Ok(())
}

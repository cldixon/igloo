//! What commands share: who is signed in, and how to find an owner's instance.

use anyhow::{Result, bail};
use igloo_core::{
    Client, Name, Ref,
    auth::Auth,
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
        let client = Client::builder().cache_downloads(keep).build()?;
        let (client, problem) = self.auth.sign_in(&client, self.account.as_ref()).await?;
        if let Some(problem) = problem {
            note(format!("Going on without your account: {problem}"));
        }
        Ok(client)
    }

    /// The instance that publishes for an owner: the one named on the command line, or the one
    /// logged in to.
    pub async fn instance(
        &self,
        client: &Client,
        owner: &Authority,
        args: &InstanceArgs,
    ) -> Result<InstanceClient> {
        let (named, token) = (args.instance.as_deref(), args.token.as_deref());
        let found = self.auth.find_instance(client, owner, named, token).await?;
        Ok(found)
    }

    /// The instance of a dataset's owner, after checking that it is theirs.
    pub async fn instance_of(
        &self,
        client: &Client,
        name: &Name,
        args: &InstanceArgs,
    ) -> Result<(InstanceClient, WhoAmI)> {
        no_version(name)?;
        let instance = self.instance(client, &name.authority, args).await?;
        let who = instance.whoami().await?;
        instance.check_owner(client, name, &who).await?;
        Ok((instance, who))
    }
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

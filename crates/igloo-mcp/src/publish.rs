//! The writing tools' connection to whatever publishes for the user.

use std::{path::PathBuf, sync::Arc};

use igloo_core::{
    Client, Error, Name, Ref, Result,
    auth::Auth,
    publish::{Details, InstanceClient, MemberLimits, MembersRequest, PlanOptions, WhoAmI, plan},
};

/// What to publish.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishRequest {
    /// The folder to publish: every file in it.
    pub dir: PathBuf,
    /// `handle/dataset`.
    pub name: String,
    pub private: bool,
    pub note: Option<String>,
}

/// A version that was published.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Published {
    pub name: String,
    pub pinned: String,
    pub version: u64,
    /// What it is now. A dataset that exists keeps the visibility it has.
    pub private: bool,
    /// Files that were left out, or are published as something else than one might think.
    pub notes: Vec<String>,
}

/// Who can read a private dataset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Members {
    pub people: Vec<String>,
    /// How long someone just removed can still use what they have.
    pub limits: MemberLimits,
}

/// Publishes and shares as the user.
#[async_trait::async_trait]
pub trait Publisher: Send + Sync {
    async fn publish(&self, request: PublishRequest) -> Result<Published>;

    /// Change who can read a private dataset. People are handles or DIDs. Returns everyone who
    /// can read it afterwards.
    async fn change_members(
        &self,
        name: &str,
        add: &[String],
        remove: &[String],
    ) -> Result<Members>;
}

/// Publishes through the user's own instance, with the token saved by `igloo login --instance`,
/// or `IGLOO_INSTANCE` and `IGLOO_TOKEN`.
pub struct InstancePublisher {
    auth: Auth,
    client: Client,
}

impl InstancePublisher {
    pub fn new(auth: Auth, client: Client) -> Self {
        Self { auth, client }
    }

    async fn find(&self, name: &str) -> Result<(Client, Name, InstanceClient, WhoAmI)> {
        let name: Name = name.parse()?;
        if name.reference != Ref::Latest {
            return Err(Error::Unsupported(
                "give the dataset without a version".into(),
            ));
        }
        // Being signed in only helps to see what the last version of a private dataset had.
        let (client, _) = self.auth.sign_in(&self.client, None).await?;
        let var = |name| std::env::var(name).ok();
        let (named, token) = (var("IGLOO_INSTANCE"), var("IGLOO_TOKEN"));
        let instance = self
            .auth
            .find_instance(&client, &name.authority, named.as_deref(), token.as_deref())
            .await?;
        let who = instance.whoami().await?;
        instance.check_owner(&client, &name, &who).await?;
        Ok((client, name, instance, who))
    }
}

#[async_trait::async_trait]
impl Publisher for InstancePublisher {
    async fn publish(&self, request: PublishRequest) -> Result<Published> {
        if !request.dir.is_dir() {
            return Err(Error::Unsupported(format!(
                "{} is not a folder",
                request.dir.display()
            )));
        }
        let details = Details {
            meta: None,
            note: request.note,
        };
        details.validate()?;
        let (client, name, instance, _) = self.find(&request.name).await?;
        let mut target = instance
            .target(Some(&client), &name.dataset, request.private)
            .await?;
        let mut plan = plan(&[request.dir], &PlanOptions::default(), Arc::new(())).await?;
        if let Some(previous) = &target.previous_manifest
            && plan.is_same_as(previous)
        {
            return Err(Error::Unsupported(format!(
                "nothing changed since version {} of {name}, so there is nothing to publish",
                previous.version
            )));
        }
        let skipped = plan
            .skipped
            .iter()
            .map(|skipped| format!("left out {}: {}", skipped.path.display(), skipped.reason));
        let odd = plan.files.iter().filter_map(|file| {
            let problem = file.problem.as_ref()?;
            Some(format!(
                "{} is published as just a file: {problem}",
                file.entry.path
            ))
        });
        let notes = skipped.chain(odd).take(50).collect();
        let done = instance
            .publish_plan(
                Some(&client),
                &mut target,
                &mut plan,
                &details,
                Arc::new(()),
            )
            .await?;
        Ok(Published {
            pinned: done.response.pinned_name()?.to_string(),
            name: done.response.name,
            version: done.response.version,
            private: done.private,
            notes,
        })
    }

    async fn change_members(
        &self,
        name: &str,
        add: &[String],
        remove: &[String],
    ) -> Result<Members> {
        let (_, name, instance, _) = self.find(name).await?;
        let request = MembersRequest {
            dataset: name.dataset,
            add: add.to_vec(),
            remove: remove.to_vec(),
        };
        let update = instance.update_members(&request).await?;
        let people = update
            .members
            .into_iter()
            .map(|member| match member.handle {
                Some(handle) => format!("{handle} ({})", member.did),
                None => member.did.to_string(),
            });
        Ok(Members {
            people: people.collect(),
            limits: update.limits,
        })
    }
}

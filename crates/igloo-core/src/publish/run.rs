//! Publishing a version, start to finish.

use std::sync::Arc;

use bytes::Bytes;
use futures::{FutureExt, future::BoxFuture};

use super::planning::Plan;
use super::upload::{Source, Upload, Uploader};
use super::*;
use crate::client::Client;
use crate::error::{Error, Result};
use crate::manifest::{Manifest, manifest_ref};
use crate::name::{Did, Handle, Name, Slug};
use crate::progress::{Progress, Stage};

/// Which dataset is about to get a new version, and what it already has.
#[derive(Debug, Clone)]
pub struct Target {
    pub who: WhoAmI,
    pub dataset: Slug,
    /// Fixed when the dataset is first published.
    pub private: bool,
    /// The number the new version will have.
    pub version: u64,
    /// The newest version so far.
    pub previous: Option<ManifestRef>,
    /// Its manifest, if it could be read. Without it nothing is lost but some work: the instance
    /// still says which uploads the bucket already has.
    pub previous_manifest: Option<Manifest>,
}

impl Target {
    pub fn owner(&self) -> &Did {
        &self.who.owner
    }
    pub fn handle(&self) -> Option<&Handle> {
        self.who.handle.as_ref()
    }
    /// `<handle or did>/<dataset>`.
    pub fn name(&self) -> String {
        match self.handle() {
            Some(handle) => format!("{handle}/{}", self.dataset),
            None => format!("{}/{}", self.owner(), self.dataset),
        }
    }
}

/// What to say about a new version.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Details {
    /// Replaces the dataset's title, description and so on. Fields left out stay as they are.
    pub meta: Option<Meta>,
    /// What changed in this version.
    pub note: Option<String>,
}

impl Details {
    /// Check the limits, to fail before any work is done.
    pub fn validate(&self) -> Result<()> {
        if let Some(meta) = &self.meta {
            meta.validate()?;
        }
        if self.note.as_ref().is_some_and(|n| n.chars().count() > 1000) {
            return Err(Error::Unsupported(
                "the note is over 1000 characters".into(),
            ));
        }
        Ok(())
    }
}

/// A version that is out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Published {
    #[serde(flatten)]
    pub response: PublishResponse,
    pub manifest: ManifestRef,
    pub private: bool,
    /// Bytes sent to the bucket.
    pub sent_bytes: u64,
}

impl InstanceClient {
    /// Look up what publishing `dataset` would add to, and check that the token allows it.
    ///
    /// `private` matters only for a dataset that has no version yet. `client` is used to read the
    /// previous manifest of a private dataset.
    pub async fn target(
        &self,
        client: Option<&Client>,
        dataset: &Slug,
        private: bool,
    ) -> Result<Target> {
        let who = self.whoami().await?;
        let forbidden = |message: String| Error::Forbidden {
            url: self.origin().origin().ascii_serialization(),
            message,
        };
        if !who.token.actions.contains(&Action::Publish) {
            return Err(forbidden(format!(
                "the token {:?} may not publish; make one that can in the instance's console",
                who.token.name
            )));
        }
        let covers = |name: &String| name == "*" || name == dataset.as_str();
        if !who.token.datasets.iter().any(covers) {
            return Err(forbidden(format!(
                "the token {:?} is not for {dataset}",
                who.token.name
            )));
        }
        let mut target = Target {
            who,
            dataset: dataset.clone(),
            private,
            version: 1,
            previous: None,
            previous_manifest: None,
        };
        self.refresh(client, &mut target).await?;
        Ok(target)
    }

    async fn refresh(&self, client: Option<&Client>, target: &mut Target) -> Result<()> {
        let next = self.next_version(&target.dataset).await?;
        target.version = next.version;
        let Some(previous) = next.previous else {
            return Ok(());
        };
        let public = match self.versions(&target.dataset).await? {
            Some(versions) => !versions.private,
            // An older instance. Its gate shows everyone which datasets are public.
            None => match self.gate()?.dataset(target.owner(), &target.dataset).await {
                Ok(_) => true,
                Err(Error::Http { status: 404, .. }) => false,
                Err(error) => return Err(error),
            },
        };
        if public && target.private {
            return Err(Error::Unsupported(format!(
                "{} is already public; its visibility can only be changed in the instance's \
                 console",
                target.name()
            )));
        }
        target.private = !public;
        target.previous = Some(previous.manifest);
        target.previous_manifest = self.manifest(client, target, previous.manifest).await;
        Ok(())
    }

    /// The manifest of an earlier version, from wherever it can be had.
    async fn manifest(
        &self,
        client: Option<&Client>,
        target: &Target,
        reference: ManifestRef,
    ) -> Option<Manifest> {
        if let Some(client) = client
            && let Some(manifest) = client.cached_manifest(reference).await
        {
            return Some(manifest);
        }
        let result = if target.private {
            let owner = target.owner().clone();
            let name = Name::pinned(owner, target.dataset.clone(), reference.sha256);
            match client {
                Some(client) => client
                    .resolve_name(&name)
                    .await
                    .map(|dataset| dataset.manifest().clone()),
                None => return None,
            }
        } else {
            let gate = self.gate().ok()?;
            gate.manifest(target.owner(), &target.dataset, reference)
                .await
                .map(|(_, manifest)| manifest)
        };
        result
            .inspect_err(|error| tracing::debug!(%error, "could not read the previous manifest"))
            .ok()
    }

    /// Upload what is new and publish it. If someone else published meanwhile, the manifest is
    /// made again for the next number, once.
    pub async fn publish_plan(
        &self,
        client: Option<&Client>,
        target: &mut Target,
        plan: &mut Plan,
        details: &Details,
        progress: Arc<dyn Progress>,
    ) -> Result<Published> {
        details.validate()?;
        if let Some(previous) = &target.previous_manifest {
            plan.reuse(previous);
        }
        // Finds problems, such as too many files, before anything is sent.
        plan.manifest(target.owner(), &target.dataset, target.version)
            .to_bytes()?;
        let uploads = uploads(plan);
        if target.who.read_only && !uploads.is_empty() {
            return Err(Error::ReadOnly);
        }
        let uploader = Uploader::new(self, &target.dataset, progress.clone());
        progress.start(
            Stage::Uploading,
            uploads.iter().map(|upload| upload.object.size()).sum(),
        );
        let sent = uploader.upload(uploads).await;
        progress.finish();
        let sent_bytes = sent?;

        let (owner, dataset) = (target.owner().clone(), target.dataset.clone());
        let (plan, owner, dataset) = (&*plan, &owner, &dataset);
        let build = |version: u64, _: bool| {
            async move {
                let bytes = plan.manifest(owner, dataset, version).to_bytes()?;
                let reference = manifest_ref(&bytes);
                let upload = Upload {
                    object: UploadObject::Manifest {
                        sha256: reference.sha256,
                        size: reference.size,
                    },
                    source: Source::Memory(bytes.clone().into()),
                };
                Uploader::new(self, dataset, Arc::new(()))
                    .upload(vec![upload])
                    .await?;
                Ok(bytes)
            }
            .boxed()
        };
        self.publish_built(client, target, details, sent_bytes, build)
            .await
    }

    /// Publish the manifest that `build` makes and stores for a version number, trying again after a
    /// version conflict; `build` is told whether this is the second try. It returns boxed futures
    /// because those of async closures cannot be said to be `Send`.
    pub(crate) async fn publish_built<'a>(
        &self,
        client: Option<&Client>,
        target: &mut Target,
        details: &Details,
        sent_bytes: u64,
        build: impl Fn(u64, bool) -> BoxFuture<'a, Result<Vec<u8>>> + Send + Sync,
    ) -> Result<Published> {
        for retry in [false, true] {
            let bytes = build(target.version, retry).await?;
            let manifest = manifest_ref(&bytes);
            let request = PublishRequest {
                dataset: target.dataset.clone(),
                private: target.private,
                manifest,
                meta: details.meta.clone(),
                note: details.note.clone(),
            };
            let response = match self.publish(&request).await {
                Err(error) if error.is_transient() => {
                    self.lost_answer(target, manifest, error).await
                }
                result => result,
            };
            match response {
                Ok(response) => {
                    if let Some(client) = client {
                        client
                            .remember_manifest(target.private, manifest, bytes.into())
                            .await;
                    }
                    return Ok(Published {
                        response,
                        manifest,
                        private: target.private,
                        sent_bytes,
                    });
                }
                Err(Error::VersionConflict { expected }) if !retry => {
                    self.refresh(client, target).await?;
                    // The instance knows best, should it have moved on again.
                    target.version = target.version.max(expected);
                }
                Err(error) => return Err(error),
            }
        }
        unreachable!("the second try returns")
    }

    /// The connection broke while publishing. Find out whether it worked.
    async fn lost_answer(
        &self,
        target: &Target,
        manifest: ManifestRef,
        error: Error,
    ) -> Result<PublishResponse> {
        let next = self.next_version(&target.dataset).await;
        let published = next.is_ok_and(|next| {
            next.previous
                .is_some_and(|previous| previous.manifest == manifest)
        });
        if !published {
            return Err(error);
        }
        let (owner, dataset) = (target.owner(), &target.dataset);
        let collection = crate::record::DATASET_COLLECTION;
        Ok(PublishResponse {
            name: target.name(),
            pinned: Name::pinned(owner.clone(), dataset.clone(), manifest.sha256).to_string(),
            version: target.version,
            uri: if target.private {
                format!("at:space/{owner}/{collection}/{dataset}/{owner}/{collection}/{dataset}")
            } else {
                format!("at://{owner}/{collection}/{dataset}")
            },
        })
    }
}

/// Everything that may have to be sent, each object once.
fn uploads(plan: &Plan) -> Vec<Upload> {
    let mut seen = std::collections::HashSet::new();
    let mut uploads = Vec::new();
    for file in &plan.files {
        let entry = &file.entry;
        if !file.reused && seen.insert(entry.key.clone()) {
            uploads.push(Upload {
                object: UploadObject::Blob {
                    sha256: entry.sha256,
                    size: entry.size,
                },
                source: Source::File {
                    path: file.source.clone(),
                    stamp: file.stamp,
                },
            });
        }
        if let (Some(blake3), Some(outboard), false) =
            (entry.blake3, &entry.outboard, file.outboard.is_empty())
            && seen.insert(outboard.key.clone())
        {
            uploads.push(Upload {
                object: UploadObject::Outboard {
                    blake3,
                    sha256: Some(Sha256::of(&file.outboard)),
                    size: outboard.size,
                },
                source: Source::Memory(Bytes::from(file.outboard.clone())),
            });
        }
    }
    uploads
}

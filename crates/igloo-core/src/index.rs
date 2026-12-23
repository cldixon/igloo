//! A list of the private datasets this computer has seen, so that a search can include them.
//!
//! No server has such a list: the main site never learns about private data. It is a file among
//! the private half of the cache, so clearing private data removes it too.

use std::{io, path::PathBuf};

use serde::{Deserialize, Serialize};

use crate::cache::{Cache, Visibility};
use crate::error::Result;
use crate::name::{Did, Slug};
use crate::private_file::write_private;
use crate::site::{DatasetSummary, SearchQuery};

/// The most datasets remembered. The oldest go first.
const LIMIT: usize = 5000;

#[derive(Debug, Clone)]
pub struct PrivateIndex {
    path: PathBuf,
}

#[derive(Default, Serialize, Deserialize)]
struct Contents {
    /// Last seen first.
    datasets: Vec<DatasetSummary>,
}

impl PrivateIndex {
    /// The index that belongs to a cache.
    pub fn of(cache: &Cache) -> Self {
        Self {
            path: cache.private_dir().join("datasets.json"),
        }
    }

    /// Everything in it. A damaged file counts as empty: it fills up again.
    pub fn list(&self) -> Vec<DatasetSummary> {
        std::fs::read(&self.path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Contents>(&bytes).ok())
            .unwrap_or_default()
            .datasets
    }

    fn write(&self, mut datasets: Vec<DatasetSummary>) -> Result<()> {
        datasets.truncate(LIMIT);
        let json = serde_json::to_vec(&Contents { datasets }).map_err(io::Error::other)?;
        Ok(write_private(&self.path, &json)?)
    }

    /// Add datasets, or update them.
    pub fn remember(&self, new: Vec<DatasetSummary>) -> Result<()> {
        let mut datasets = self.list();
        for mut summary in new {
            let same = |old: &DatasetSummary| old.did == summary.did && old.slug == summary.slug;
            if let Some(at) = datasets.iter().position(same) {
                let old = datasets.remove(at);
                // An older version was opened, or the source does not list columns: the pinned name
                // tells whether what we knew is still the latest.
                if summary.latest.is_none() && old.pinned == summary.pinned {
                    summary.latest = old.latest;
                }
                if summary.handle.is_none() && old.handle.is_some() {
                    (summary.handle, summary.name) = (old.handle, old.name);
                }
            }
            datasets.insert(0, summary);
        }
        self.write(datasets)
    }

    pub fn forget(&self, did: &Did, slug: &Slug) -> Result<()> {
        let mut datasets = self.list();
        let before = datasets.len();
        datasets.retain(|old| old.did != *did || old.slug != *slug);
        if datasets.len() < before {
            self.write(datasets)?;
        }
        Ok(())
    }

    pub fn search(&self, query: &SearchQuery) -> Vec<DatasetSummary> {
        let mut found = self.list();
        found.retain(|dataset| matches(dataset, query));
        found
    }
}

impl Cache {
    fn private_dir(&self) -> PathBuf {
        self.root().join(Visibility::Private.directory())
    }
}

/// Whether a dataset fits a query, in the way the main site does it: every word of `q` is
/// somewhere in its text, and `column` and `type` are about the same column.
pub fn matches(dataset: &DatasetSummary, query: &SearchQuery) -> bool {
    let lower = |text: &str| text.to_lowercase();
    let columns = dataset.latest.iter().flat_map(|latest| &latest.columns);
    let mut text = vec![lower(&dataset.name), dataset.did.to_string()];
    let prose = [&dataset.title, &dataset.description, &dataset.license];
    text.extend(prose.into_iter().flatten().map(|text| lower(text)));
    text.extend(dataset.tags.iter().cloned());
    text.extend(columns.clone().map(|column| lower(&column.name)));
    let words = query.q.as_deref().map(lower).unwrap_or_default();
    let has_words = words
        .split_whitespace()
        .all(|word| text.iter().any(|text| text.contains(word)));

    let name = query.column.as_deref().map(lower);
    let kind = query.column_type.as_deref().map(lower);
    let has_column = (name.is_none() && kind.is_none())
        || columns.into_iter().any(|column| {
            name.as_ref()
                .is_none_or(|name| lower(&column.name).contains(name))
                && kind
                    .as_ref()
                    .is_none_or(|kind| lower(&column.column_type) == *kind)
        });
    let mut formats = dataset.latest.iter().flat_map(|latest| &latest.formats);
    let has_format = query
        .format
        .as_ref()
        .is_none_or(|format| formats.any(|f| f.as_str() == format));
    let has_tag = query
        .tag
        .as_ref()
        .is_none_or(|tag| dataset.tags.contains(tag));
    let is_owner = query.owner.as_ref().is_none_or(|owner| {
        let handle = dataset.handle.as_ref().map(|handle| handle.as_str());
        dataset.did.as_str() == owner || handle == Some(lower(owner).as_str())
    });
    has_words && has_column && has_format && has_tag && is_owner
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(did: &str) -> DatasetSummary {
        let json = include_str!("../../../spec/fixtures/api/site.search.response.json");
        let results: crate::site::SearchResults = serde_json::from_str(json).unwrap();
        DatasetSummary {
            did: did.parse().unwrap(),
            ..results.datasets[0].clone()
        }
    }

    #[test]
    fn remembers_and_forgets() {
        let dir = tempfile::tempdir().unwrap();
        let cache = Cache::new(dir.path());
        let index = PrivateIndex::of(&cache);
        assert!(index.list().is_empty());
        let (a, b) = (summary("did:web:a.com"), summary("did:web:b.com"));
        index.remember(vec![a.clone(), b.clone()]).unwrap();
        // The owner's list has no columns; what is known of the same version stays.
        let bare = DatasetSummary {
            latest: None,
            title: Some("New".into()),
            ..a.clone()
        };
        index.remember(vec![bare]).unwrap();
        let list = index.list();
        assert_eq!((list.len(), list[0].title.as_deref()), (2, Some("New")));
        assert_eq!(list[0].latest, a.latest);
        index.forget(&a.did, &a.slug).unwrap();
        assert_eq!(index.list(), [b]);
        cache.clear_private().unwrap();
        assert!(index.list().is_empty());
    }

    #[test]
    fn matching() {
        let dataset = summary("did:web:a.com");
        let check = |change: &dyn Fn(&mut SearchQuery)| {
            let mut query = SearchQuery::default();
            change(&mut query);
            matches(&dataset, &query)
        };
        let some = |text: &str| Some(text.to_string());
        assert!(check(&|_| ()));
        assert!(check(&|q| q.q = some("RESERVOIR daily")));
        assert!(!check(&|q| q.q = some("reservoir weekly")));
        assert!(check(&|q| q.column = some("Flow")));
        assert!(check(
            &|q| (q.column, q.column_type) = (some("flow"), some("bigint"))
        ));
        assert!(!check(
            &|q| (q.column, q.column_type) = (some("flow"), some("varchar"))
        ));
        assert!(check(&|q| (q.tag, q.format) = (some("water"), some("csv"))));
        assert!(!check(&|q| q.format = some("parquet")));
        assert!(check(&|q| q.owner = some("cldixon.com")));
        assert!(!check(&|q| q.owner = some("other.com")));
    }
}

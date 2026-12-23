//! Every body in `spec/fixtures/api/` reads into its type and writes back the same.

use std::collections::BTreeSet;

use igloo_core::{location::*, publish::*, site::*};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

const DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../spec/fixtures/api");

fn round_trip<T: DeserializeOwned + Serialize>(json: &str) -> Value {
    serde_json::to_value(serde_json::from_str::<T>(json).unwrap()).unwrap()
}

#[test]
fn every_api_fixture() {
    let mut seen = BTreeSet::new();
    for entry in std::fs::read_dir(DIR).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_stem().unwrap().to_str().unwrap().to_string();
        let json = std::fs::read_to_string(&path).unwrap();
        let written = match name.as_str() {
            "gate.dataset.response" => round_trip::<GateDataset>(&json),
            "gate.error.response" => round_trip::<Value>(&json),
            "gate.info.response" => round_trip::<GateInfo>(&json),
            "gate.links.all.request" | "gate.links.request" => round_trip::<LinksRequest>(&json),
            "gate.links.response" | "gate.links.truncated.response" => {
                round_trip::<LinksResponse>(&json)
            }
            "site.dataset.response" => round_trip::<SiteDataset>(&json),
            // The instance's to send, not ours.
            "site.notify-record.request" => round_trip::<Value>(&json),
            "site.owner.response" => round_trip::<SiteOwner>(&json),
            "site.search.response" => round_trip::<SearchResults>(&json),
            "tools.dataset.response" => round_trip::<OwnedDataset>(&json),
            "tools.locations.request" => round_trip::<LocationsRequest>(&json),
            "tools.metadata.request" => round_trip::<MetadataRequest>(&json),
            "tools.versions.response" => round_trip::<Versions>(&json),
            "tools.datasets.response" => round_trip::<OwnedDatasets>(&json),
            "tools.error.response" => round_trip::<ApiError>(&json),
            "tools.members.response" => round_trip::<Members>(&json),
            "tools.members.update.request" => round_trip::<MembersRequest>(&json),
            "tools.members.update.response" => round_trip::<MembersUpdate>(&json),
            "tools.next-version.response" => round_trip::<NextVersion>(&json),
            "tools.publish.request" => round_trip::<PublishRequest>(&json),
            "tools.publish.response" | "tools.publish.private.response" => {
                round_trip::<PublishResponse>(&json)
            }
            "tools.uploads.complete.request" => round_trip::<CompleteUpload>(&json),
            "tools.uploads.complete.response" => round_trip::<CompletedUpload>(&json),
            "tools.uploads.request" => round_trip::<UploadsRequest>(&json),
            "tools.uploads.response" => round_trip::<UploadsResponse>(&json),
            "tools.whoami.response" => round_trip::<WhoAmI>(&json),
            other => panic!("no type for the fixture {other}"),
        };
        assert_eq!(
            written,
            serde_json::from_str::<Value>(&json).unwrap(),
            "{name}"
        );
        seen.insert(name);
    }
    assert!(seen.len() >= 24, "{seen:?}");
}

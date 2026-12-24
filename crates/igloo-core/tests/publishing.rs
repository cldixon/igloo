//! Publishing, against a mock instance and bucket.

mod common;

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering::SeqCst},
    time::{Duration, Instant},
};

use common::{
    World,
    instance::{Instance, ROOT, TOKEN},
    sample,
};
use igloo_core::{
    Client, Error, Slug,
    publish::{
        Details, InstanceClient, Meta, Plan, PlanOptions, Published, Target, UploadObject, plan,
    },
};

struct Setup {
    world: World,
    instance: Arc<Instance>,
    tools: InstanceClient,
    client: Client,
    files: PathBuf,
}

impl Setup {
    async fn new() -> Self {
        let world = World::new().await;
        let instance = Instance::start(world.network.clone()).await;
        let tools = InstanceClient::new(&instance.url, TOKEN).unwrap();
        let tools = tools.with_state_dir(Some(world.dir.path().join("state")));
        let files = world.dir.path().join("files");
        fs::create_dir(&files).unwrap();
        fs::write(files.join("a.csv"), "site,flow\nx,1\ny,2\n").unwrap();
        fs::write(files.join("big.bin"), sample(100_000)).unwrap();
        fs::write(files.join("same.bin"), sample(100_000)).unwrap();
        let client = world.client();
        Self {
            world,
            instance,
            tools,
            client,
            files,
        }
    }

    async fn prepare(&self) -> (Target, Plan) {
        let slug: Slug = "usbr".parse().unwrap();
        let target = self
            .tools
            .target(Some(&self.client), &slug, false)
            .await
            .unwrap();
        (target, self.plan().await)
    }

    async fn plan(&self) -> Plan {
        let paths = [self.files.clone()];
        plan(&paths, &PlanOptions::default(), Arc::new(()))
            .await
            .unwrap()
    }

    async fn publish(&self) -> Result<Published, Error> {
        let (mut target, mut plan) = self.prepare().await;
        let details = Details::default();
        self.tools
            .publish_plan(
                Some(&self.client),
                &mut target,
                &mut plan,
                &details,
                Arc::new(()),
            )
            .await
    }

    async fn download(&self) -> Vec<PathBuf> {
        let dir = self.world.dir.path().join("out");
        let dataset = self.world.client().resolve("maya.test/usbr").await.unwrap();
        dataset.fetch_all(dir).await.unwrap()
    }
}

fn state_files(setup: &Setup) -> usize {
    let dir: &Path = &setup.world.dir.path().join("state");
    fs::read_dir(dir).map_or(0, |entries| entries.count())
}

#[tokio::test]
async fn publishes_only_what_is_new() {
    let setup = Setup::new().await;
    let first = setup.publish().await.unwrap();
    assert_eq!((first.response.version, first.private), (1, false));
    let puts = setup.instance.store.puts();
    assert_eq!(
        puts.len(),
        4,
        "a.csv, big.bin once, its outboard, the manifest: {puts:?}"
    );
    assert_eq!(setup.download().await.len(), 3);

    // One more file, and one renamed.
    fs::write(setup.files.join("new.txt"), "hello").unwrap();
    fs::rename(setup.files.join("same.bin"), setup.files.join("other.bin")).unwrap();
    let (target, mut plan) = setup.prepare().await;
    assert_eq!((target.version, target.private), (2, false));
    let previous = target.previous_manifest.as_ref().unwrap();
    plan.reuse(previous);
    assert!(!plan.is_same_as(previous));
    let sum = plan.summary();
    assert_eq!(
        (sum.upload_files, sum.upload_bytes, sum.reused_files),
        (1, 5, 3)
    );
    let second = setup.publish().await.unwrap();
    assert_eq!((second.response.version, second.sent_bytes), (2, 5));
    assert_eq!(
        setup.instance.store.puts().len(),
        2,
        "new.txt and the manifest"
    );

    let (target, plan) = setup.prepare().await;
    assert!(plan.is_same_as(target.previous_manifest.as_ref().unwrap()));
}

#[tokio::test]
async fn someone_else_publishes_meanwhile() {
    let setup = Setup::new().await;
    setup.instance.rivals.store(1, SeqCst);
    let done = setup.publish().await.unwrap();
    assert_eq!(done.response.version, 2);
    assert_eq!(setup.instance.versions("usbr"), 2);
    // Only one more try.
    setup.instance.rivals.store(2, SeqCst);
    let error = setup.publish().await.unwrap_err();
    assert!(
        matches!(error, Error::VersionConflict { expected: 5 }),
        "{error}"
    );
}

#[tokio::test]
async fn a_lost_answer_does_not_publish_twice() {
    let setup = Setup::new().await;
    setup.instance.lost_answers.store(1, SeqCst);
    let done = setup.publish().await.unwrap();
    assert_eq!(
        (done.response.version, setup.instance.versions("usbr")),
        (1, 1)
    );
    assert_eq!(done.response.name, "maya.test/usbr");
}

#[tokio::test]
async fn large_files_go_in_parts_and_can_be_continued() {
    let setup = Setup::new().await;
    setup.instance.part_size.store(30_000, SeqCst);
    // A plain refusal of one part: new links are asked for, and it works.
    setup.instance.store.refuse_puts.store(1, SeqCst);
    fs::remove_file(setup.files.join("a.csv")).unwrap();
    let first = setup.publish().await.unwrap();
    assert_eq!(first.sent_bytes, 100_064, "the file and its outboard");
    assert_eq!(state_files(&setup), 0);
    assert_eq!(setup.download().await.len(), 2);

    // The bucket goes away after two of four parts.
    let data: Vec<u8> = sample(100_000).into_iter().rev().collect();
    fs::write(setup.files.join("big.bin"), &data).unwrap();
    setup.instance.store.puts();
    let store = setup.instance.store.clone();
    *store.parts_allowed.lock().unwrap() = Some(2);
    let error = setup.publish().await.unwrap_err();
    assert!(error.is_transient(), "{error}");
    *store.parts_allowed.lock().unwrap() = None;
    let parts = || store.puts().iter().filter(|put| put.contains('#')).count();
    assert_eq!((parts(), state_files(&setup)), (2, 1));
    setup.publish().await.unwrap();
    assert_eq!(parts(), 2, "only the missing ones");
    assert_eq!(state_files(&setup), 0);
    setup.download().await;
}

#[tokio::test]
async fn refusals() {
    let setup = Setup::new().await;
    let slug: Slug = "usbr".parse().unwrap();
    let wrong = InstanceClient::new(&setup.instance.url, "igloo_pat_wrong").unwrap();
    let error = wrong.whoami().await.unwrap_err();
    assert!(matches!(error, Error::Unauthorized { .. }), "{error}");
    assert!(InstanceClient::new(&setup.instance.url, "wrong").is_err());

    setup.instance.uploads_off.store(true, SeqCst);
    assert!(matches!(
        setup.publish().await.unwrap_err(),
        Error::UploadsOff(_)
    ));
    setup.instance.read_only.store(true, SeqCst);
    assert!(matches!(
        setup.publish().await.unwrap_err(),
        Error::ReadOnly
    ));
    assert!(matches!(
        setup.tools.uploads(&slug, vec![]).await,
        Err(Error::ReadOnly)
    ));

    *setup.instance.actions.lock().unwrap() = vec!["read"];
    let error = setup.tools.target(None, &slug, false).await.unwrap_err();
    assert!(matches!(error, Error::Forbidden { .. }), "{error}");
    let error = setup.tools.members(&slug).await.unwrap_err();
    assert!(matches!(error, Error::Forbidden { .. }), "{error}");
    assert_eq!(setup.instance.versions("usbr"), 0);
}

#[tokio::test]
async fn a_file_that_changes_while_it_is_published() {
    let setup = Setup::new().await;
    let (mut target, mut plan) = setup.prepare().await;
    fs::write(setup.files.join("a.csv"), "site,flow\nz,1\ny,2\nand more\n").unwrap();
    let details = Details {
        meta: Some(Meta {
            title: Some("Flows".into()),
            ..Default::default()
        }),
        note: None,
    };
    let result = setup
        .tools
        .publish_plan(None, &mut target, &mut plan, &details, Arc::new(()))
        .await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("changed while"), "{error}");
    assert_eq!(setup.instance.versions("usbr"), 0);
}

#[tokio::test]
async fn location_reports() {
    let setup = Setup::new().await;
    setup.publish().await.unwrap();
    let dataset = setup.client.resolve("maya.test/usbr").await.unwrap();
    let check = async || dataset.check_locations(Arc::new(())).await.unwrap();
    let reports = check().await;
    assert_eq!((reports.len(), reports[0].good_files), (1, 3));
    assert!(reports[0].problems.is_empty());
    let key = &dataset.manifest().file("a.csv").unwrap().key;
    setup.instance.store.flip(&format!("{ROOT}{key}"), 3);
    let reports = check().await;
    assert_eq!((reports[0].good_files, reports[0].problems.len()), (2, 1));
    assert_eq!(reports[0].problems[0].what, "a.csv");
}

#[tokio::test]
async fn too_many_requests() {
    let setup = Setup::new().await;
    // Waits as long as it is told, and tries again.
    *setup.instance.limited.lock().unwrap() = (1, "1");
    let began = Instant::now();
    setup.tools.whoami().await.unwrap();
    assert!(began.elapsed() >= Duration::from_secs(1));

    // Not forever: neither for too long, nor too often.
    *setup.instance.limited.lock().unwrap() = (1, "3600");
    let began = Instant::now();
    let error = setup.tools.whoami().await.unwrap_err();
    assert!(began.elapsed() < Duration::from_secs(1));
    assert!(
        error.to_string().ends_with("try again in 3600 s"),
        "{error}"
    );
    *setup.instance.limited.lock().unwrap() = (usize::MAX, "0");
    setup.instance.log();
    let error = setup.tools.whoami().await.unwrap_err();
    assert!(matches!(error, Error::RateLimited { .. }), "{error}");
    assert_eq!(setup.instance.log().len(), 3);
}

#[tokio::test]
async fn a_gate_that_limits_requests_is_asked_again() {
    let setup = Setup::new().await;
    setup.publish().await.unwrap();
    *setup.instance.limited.lock().unwrap() = (1, "1");
    assert_eq!(setup.download().await.len(), 3);
}

#[tokio::test]
async fn nothing_is_overwritten() {
    let setup = Setup::new().await;
    setup.instance.key_taken.store(true, SeqCst);
    let error = setup.publish().await.unwrap_err();
    assert!(matches!(error, Error::KeyTaken(_)), "{error}");
    assert!(error.to_string().contains("never overwrites"), "{error}");
    assert!(!error.is_transient());
    assert_eq!(setup.instance.versions("usbr"), 0);
}

#[tokio::test]
async fn the_bucket_checks_outboards_too() {
    let setup = Setup::new().await;
    setup.publish().await.unwrap();
    let sums = setup.instance.checksums.lock().unwrap().clone();
    // Two files, one outboard and the manifest: every one of them by its sha256.
    assert_eq!(sums.len(), 4, "{sums:?}");
    assert!(sums.iter().all(Option::is_some), "{sums:?}");
}

#[tokio::test]
async fn too_many_parts_for_one_request() {
    let setup = Setup::new().await;
    let slug: Slug = "usbr".parse().unwrap();
    let object = UploadObject::Blob {
        sha256: common::sha256(b"x"),
        size: 5 << 40,
    };
    let error = setup.tools.uploads(&slug, vec![object; 6]).await;
    let error = error.err().unwrap().to_string();
    assert!(error.contains("60000 parts"), "{error}");
    assert!(setup.instance.log().is_empty(), "nothing was asked");
}

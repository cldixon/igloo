//! Reading, downloading and uploading.

mod common;

use std::{fs, path::Path, sync::Arc, sync::atomic::Ordering::SeqCst, time::Duration};

use common::{Instance, SHARE, SIGNATURE, TOKEN};
use igloo_core::{
    Client, Dataset, Downloaded, Error, Outcome, RemoteFile, SignIns, Token, collect_files,
};

struct Setup {
    instance: Arc<Instance>,
    client: Client,
    dir: tempfile::TempDir,
}

async fn setup() -> Setup {
    let instance = Instance::start().await;
    let dir = tempfile::tempdir().unwrap();
    let client = Client::new(SignIns::new(dir.path().join("config"), false))
        .unwrap()
        .retry_delay(Duration::from_millis(1))
        .unwrap()
        .with_token(instance.url.parse().unwrap(), Token::new(TOKEN).unwrap())
        .default_instance(instance.url.parse().unwrap());
    Setup {
        instance,
        client,
        dir,
    }
}

fn sample(size: usize) -> Vec<u8> {
    (0..size).map(|i| (i * 31 % 251) as u8).collect()
}

async fn download(dataset: &Dataset, dir: &Path) -> Vec<Downloaded> {
    RemoteFile::download(dataset.files(), dir, &())
        .await
        .unwrap()
}

fn saved(done: &[Downloaded]) -> usize {
    done.iter()
        .filter(|d| matches!(d.outcome, Ok(Outcome::Saved(_))))
        .count()
}

#[tokio::test]
async fn reads_parts_with_one_link_and_never_shows_the_token_to_the_bucket() {
    let Setup {
        instance, client, ..
    } = setup().await;
    let bytes = sample(300_000);
    instance.bucket.put("drafts/big 100%.bin", bytes.clone());
    let dataset = client.open("drafts").await.unwrap();
    let file = dataset.file("big 100%.bin").unwrap();
    for range in [0..10, 299_990..300_000, 5..5, 0..300_000] {
        let read = file.read_range(range.clone()).await.unwrap();
        assert_eq!(read, bytes[range.start as usize..range.end as usize]);
    }
    assert!(file.read_range(0..300_001).await.is_err());
    let asked = instance.requests("GET");
    let asked = asked.iter().filter(|r| r.path == "/drafts/big 100%.bin");
    assert_eq!(asked.count(), 1, "one link does for all");
    assert_eq!(instance.bucket.requests(), 3);

    // A link that ran out is replaced, and hiccups are waited out.
    instance.bucket.refusals.store(1, SeqCst);
    instance.bucket.hiccups.store(1, SeqCst);
    assert_eq!(file.read_range(1..3).await.unwrap(), bytes[1..3]);

    instance.stream.store(true, SeqCst);
    let file = client
        .open("drafts")
        .await
        .unwrap()
        .file("big 100%.bin")
        .unwrap();
    let before = instance.bucket.requests();
    assert_eq!(file.read_range(7..9).await.unwrap(), bytes[7..9]);
    assert_eq!(instance.bucket.requests(), before);
}

#[tokio::test]
async fn errors_hide_links_and_say_what_to_do() {
    let Setup {
        instance,
        client,
        dir,
    } = setup().await;
    let dataset = client.open("flows").await.unwrap();
    let file = dataset.file("notes.txt").unwrap();
    instance.bucket.refusals.store(100, SeqCst);
    let error = file.read_range(0..5).await.unwrap_err();
    assert!(
        matches!(&error, Error::Bucket { status: 403, .. }),
        "{error:?}"
    );
    instance.bucket.refusals.store(0, SeqCst);
    *instance.redirect.lock().unwrap() = Some("http://127.0.0.1:1".into());
    let gone = file.read_range(0..5).await.unwrap_err();
    *instance.redirect.lock().unwrap() = Some("http://bucket.example.com".into());
    let unsafe_link = file.read_range(0..5).await.unwrap_err();
    for error in [error, gone, unsafe_link] {
        let text = format!("{error} {error:?}");
        assert!(
            !text.contains(SIGNATURE) && !text.contains("notes.txt?"),
            "{text}"
        );
    }

    let stranger = Client::new(SignIns::new(dir.path().join("none"), false)).unwrap();
    let name = format!("{}/drafts", instance.host());
    let Err(error) = stranger.open(&name).await else {
        panic!()
    };
    assert_eq!(error.code(), Some("NotFound"));
    assert!(
        error
            .hint()
            .unwrap()
            .contains(&format!("igloo login {}", instance.host()))
    );
    let bad = stranger.with_token(
        instance.url.parse().unwrap(),
        Token::new("igloo_x").unwrap(),
    );
    let Err(error) = bad.open(&format!("{}/flows", instance.host())).await else {
        panic!()
    };
    assert_eq!(error.code(), Some("InvalidToken"));

    // A token for one instance is not for another.
    let other = Instance::start().await;
    client
        .open(&format!("{}/flows", other.host()))
        .await
        .unwrap();
    assert!(
        other
            .requests("GET")
            .iter()
            .all(|r| r.header("authorization").is_empty())
    );
}

#[tokio::test]
async fn reads_a_share_link_without_a_token() {
    let Setup {
        instance,
        client,
        dir,
    } = setup().await;
    let dataset = client
        .open(&format!("{}/s/{SHARE}", instance.url))
        .await
        .unwrap();
    assert_eq!(saved(&download(&dataset, dir.path()).await), 1);
    assert!(dir.path().join("a b/zip codes.csv").exists());
    assert!(
        instance
            .requests("GET")
            .iter()
            .all(|r| r.header("authorization").is_empty())
    );
}

#[tokio::test]
async fn downloads_resume_and_skip() {
    let Setup {
        instance,
        client,
        dir,
    } = setup().await;
    instance.page_size.store(2, SeqCst);
    let bytes = sample(1_000_000);
    instance.bucket.put("flows/big.bin", bytes.clone());
    instance.bucket.put("flows/empty", "");
    let out = dir.path().join("out");
    let dataset = client.open("flows").await.unwrap();
    assert_eq!(dataset.files().len(), 5);

    // Broken off three times, and still complete.
    instance.bucket.cuts.store(3, SeqCst);
    assert_eq!(saved(&download(&dataset, &out).await), 5);
    assert_eq!(fs::read(out.join("big.bin")).unwrap(), bytes);
    assert_eq!(fs::read(out.join("empty")).unwrap(), b"");
    let resumed = instance
        .bucket
        .seen
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.header("range").starts_with("bytes=") && !r.header("if-range").is_empty())
        .count();
    assert!(resumed >= 2, "{resumed}");
    let names = |dir: &Path| {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
    };
    assert!(
        !names(&out).any(|name| name.starts_with('.')),
        "no partial files are left"
    );

    instance.bucket.forget_requests();
    assert_eq!(saved(&download(&dataset, &out).await), 0);
    assert_eq!(instance.bucket.requests(), 0);

    // Broken off for good, then carried on by another run.
    fs::remove_file(out.join("big.bin")).unwrap();
    instance.bucket.cuts.store(1, SeqCst);
    let first = client.clone().retry_delay(Duration::from_secs(60)).unwrap();
    let dataset = first.open("flows").await.unwrap();
    let one = [dataset.file("big.bin").unwrap()];
    let stopped = RemoteFile::download(&one, &out, &());
    assert!(
        tokio::time::timeout(Duration::from_millis(500), stopped)
            .await
            .is_err()
    );
    let partial = names(&out).find(|name| name.ends_with(".part")).unwrap();
    let there = fs::metadata(out.join(partial)).unwrap().len();
    assert!(there > 0 && there < 1_000_000, "{there}");
    instance.bucket.forget_requests();
    let dataset = client.open("flows").await.unwrap();
    assert_eq!(saved(&download(&dataset, &out).await), 1);
    let range = instance.bucket.seen.lock().unwrap()[0]
        .header("range")
        .to_owned();
    assert_eq!(range, format!("bytes={there}-"));
    assert_eq!(fs::read(out.join("big.bin")).unwrap(), bytes);
}

#[tokio::test]
async fn a_file_that_changes_is_not_mixed() {
    let Setup {
        instance,
        client,
        dir,
    } = setup().await;
    let old = client.open("flows").await.unwrap();
    instance
        .bucket
        .put("flows/2026/may.csv", "site,flow\nz,9.9\nb,2\n");
    let done = download(&old, dir.path()).await;
    let may = done.iter().find(|d| d.path == "2026/may.csv").unwrap();
    assert!(matches!(may.outcome, Err(Error::Changed(_))), "{may:?}");
    assert_eq!(saved(&done), 2, "the others are fine");
    assert!(!dir.path().join("2026/may.csv").exists());
    let done = download(&client.open("flows").await.unwrap(), dir.path()).await;
    assert_eq!(saved(&done), 1);
}

#[tokio::test]
async fn downloads_stay_in_their_folder() {
    let Setup {
        instance,
        client,
        dir,
    } = setup().await;
    for path in ["../evil", "a/../../evil", "/etc/evil", "x\\..\\evil", "."] {
        instance.bucket.put(&format!("flows/{path}"), "evil");
    }
    let out = dir.path().join("out");
    let done = download(&client.open("flows").await.unwrap(), &out).await;
    assert_eq!(saved(&done), 3);
    assert_eq!(done.iter().filter(|d| d.outcome.is_err()).count(), 5);
    assert!(!dir.path().join("evil").exists());
}

#[tokio::test]
async fn uploads_straight_to_the_bucket() {
    let Setup {
        instance,
        client,
        dir,
    } = setup().await;
    let from = dir.path().join("data");
    fs::create_dir_all(from.join("sub")).unwrap();
    let big = sample(2_500_000);
    fs::write(from.join("sub/big.bin"), &big).unwrap();
    fs::write(from.join("empty"), "").unwrap();
    fs::write(from.join(".hidden"), "no").unwrap();
    instance.part_size.store(1_000_000, SeqCst);
    let files = collect_files(std::slice::from_ref(&from), "new/").unwrap();
    let paths: Vec<_> = files.iter().map(|f| &*f.path).collect();
    assert_eq!(paths, ["new/data/empty", "new/data/sub/big.bin"]);

    let there = client.instance(None).await.unwrap();
    instance.bucket.hiccups.store(2, SeqCst);
    there.upload("flows", &files, false, &()).await.unwrap();
    assert_eq!(
        instance.bucket.get("flows/new/data/sub/big.bin").unwrap(),
        big
    );
    assert_eq!(instance.bucket.get("flows/new/data/empty").unwrap(), b"");

    let error = there.upload("flows", &files, false, &()).await.unwrap_err();
    assert_eq!(error.code(), Some("FileExists"));
    assert!(error.to_string().contains("new/data/empty"));
    // Links that ran out are asked for again.
    instance.bucket.refusals.store(2, SeqCst);
    there.upload("flows", &files, true, &()).await.unwrap();

    instance.writable.store(false, SeqCst);
    let error = there.upload("flows", &files, true, &()).await.unwrap_err();
    assert_eq!(error.code(), Some("ReadOnly"));
    assert!(error.hint().unwrap().contains("console"));
    let twice = [from.join("empty"), from.join("empty")];
    assert!(collect_files(&twice, "").is_err());
}

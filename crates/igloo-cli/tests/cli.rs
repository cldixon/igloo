//! The `igloo` binary against mock servers on this computer: identity and PDS, an instance with its
//! gate and bucket, a public location, and the main site.

#[path = "../../igloo-core/tests/common/mod.rs"]
mod common;

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex, atomic::Ordering::SeqCst},
};

use common::{HANDLE, OWNER, PASSWORD, READER_HANDLE, World, answer, instance::*, sample, serve};
use serde_json::{Value, json};

struct Setup {
    world: World,
    instance: Arc<Instance>,
    site: String,
    /// What the main site was asked.
    asked: Arc<Mutex<Vec<String>>>,
    dir: PathBuf,
}

struct Output {
    ok: bool,
    out: String,
    err: String,
}

impl Output {
    #[track_caller]
    fn good(self) -> String {
        assert!(self.ok, "failed: {}{}", self.out, self.err);
        self.out
    }
    #[track_caller]
    fn json(self) -> Value {
        serde_json::from_str(&self.good()).unwrap()
    }
    /// It failed, and said so.
    #[track_caller]
    fn bad(self) -> String {
        assert!(!self.ok, "should have failed: {}{}", self.out, self.err);
        self.out + &self.err
    }
}

impl Setup {
    async fn new() -> Self {
        let world = World::new().await;
        let instance = Instance::start(world.network.clone()).await;
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        let site = serve(move |request| {
            assert_eq!(request.path, "api/v1/search");
            let mut query: Vec<_> = request
                .query
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect();
            query.sort();
            log.lock().unwrap().push(query.join("&"));
            let answer_file =
                include_bytes!("../../../spec/fixtures/api/site.search.response.json");
            answer(200, *answer_file)
        })
        .await;
        let dir = world.dir.path().join("work");
        fs::create_dir_all(dir.join("data/2026")).unwrap();
        fs::write(
            dir.join("data/flows.csv"),
            "site,flow\nHoover,1.5\nPowell,2.5\n",
        )
        .unwrap();
        fs::write(dir.join("data/2026/big.bin"), sample(100_000)).unwrap();
        fs::write(dir.join("data/.secret"), "no").unwrap();
        fs::write(dir.join("data/notes.tmp"), "no").unwrap();
        fs::write(dir.join("data/.iglooignore"), "*.tmp\n").unwrap();
        Self {
            world,
            instance,
            site,
            asked,
            dir,
        }
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_igloo"));
        let home = self.world.dir.path();
        command
            .args(args)
            .current_dir(&self.dir)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", home)
            .env("NO_PROXY", "localhost,127.0.0.1")
            .env("IGLOO_ALLOW_LOOPBACK", "1")
            .env("IGLOO_PLC_URL", &self.world.network_url)
            .env("IGLOO_HANDLE_RESOLVER", &self.world.network_url)
            .env("IGLOO_DOH_URL", "http://127.0.0.1:1/")
            .env("IGLOO_MAIN_SITE", &self.site)
            .env("IGLOO_KEYCHAIN", "0")
            .env("IGLOO_CONFIG_DIR", home.join("config"))
            .env("IGLOO_CACHE_DIR", home.join("cache"));
        command
    }

    /// Run a command line. Arguments are split at spaces.
    async fn run(&self, line: &str) -> Output {
        self.run_with(line, &[], "").await
    }

    async fn run_with(&self, line: &str, env: &[(&str, &str)], input: &str) -> Output {
        let args: Vec<_> = line.split(' ').collect();
        let mut command = self.command(&args);
        command.envs(env.iter().copied());
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let input = input.to_owned();
        let output = tokio::task::spawn_blocking(move || {
            let mut child = command.spawn().unwrap();
            // A command that does not read its input may be gone already.
            let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
            child.wait_with_output().unwrap()
        });
        let output = output.await.unwrap();
        let text = |bytes| String::from_utf8(bytes).unwrap();
        let (out, err) = (text(output.stdout), text(output.stderr));
        for secret in [TOKEN, "?sig=", "sig=s", PASSWORD] {
            assert!(
                !out.contains(secret) && !err.contains(secret),
                "leaked: {out}{err}"
            );
        }
        assert!(!err.contains("panicked"), "{err}");
        Output {
            ok: output.status.success(),
            out,
            err,
        }
    }

    async fn login(&self) {
        let line = format!("login --instance {} --token-stdin", self.instance.url);
        self.run_with(&line, &[], &format!("{TOKEN}\n"))
            .await
            .good();
    }

    fn file(&self, path: &str) -> PathBuf {
        self.dir.join(path)
    }
}

fn read(path: impl AsRef<Path>) -> Vec<u8> {
    fs::read(path).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn publish_and_read_back() {
    let s = Setup::new().await;
    let publish = "publish data --as maya.test/usbr";
    let error = s.run(publish).await.bad();
    assert!(error.contains("igloo login --instance"), "{error}");
    s.login().await;

    // A dry run changes nothing.
    let plan = s.run(&format!("{publish} --dry-run --json")).await.json();
    assert_eq!(plan["version"], 1);
    assert_eq!(plan["summary"]["uploadFiles"], 2);
    let paths: Vec<_> = plan["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| &f["path"])
        .collect();
    assert_eq!(paths, ["2026/big.bin", "flows.csv"]);
    assert!(s.instance.store.puts().is_empty() && s.instance.versions("usbr") == 0);

    fs::write(s.file("README.md"), "# Flows\n").unwrap();
    let line = format!(
        "{publish} --title Flows --tag water --license CC0-1.0 --note First --readme README.md"
    );
    let output = s.run(&line).await;
    assert!(
        output.err.contains("for everyone to read"),
        "{}",
        output.err
    );
    let out = output.good();
    assert!(out.contains("Published maya.test/usbr version 1"), "{out}");
    assert!(out.contains(&format!("{OWNER}/usbr@sha256:")), "{out}");

    let info = s.run("info maya.test/usbr").await.good();
    for part in [
        "Flows", "CC0-1.0", "water", "First", "2 files", "2 rows", "flow", "DOUBLE",
    ] {
        assert!(info.contains(part), "{part} is not in {info}");
    }
    let info = s.run("info maya.test/usbr --json").await.json();
    assert_eq!(info["dataset"]["readme"], "# Flows\n");
    let pinned = info["pinned"].as_str().unwrap().to_owned();

    // Nothing new, then one new file.
    s.instance.store.puts();
    let same = s.run(publish).await.good();
    assert!(same.contains("Nothing changed since version 1"), "{same}");
    fs::write(s.file("data/more.jsonl"), "{\"a\":1}\n{\"a\":2}\n").unwrap();
    let plan = s.run(&format!("{publish} --dry-run")).await.good();
    assert!(plan.contains("1 to upload (16 B), 2 unchanged"), "{plan}");
    let done = s.run(&format!("{publish} --note More --json")).await.json();
    assert_eq!(
        (&done["version"], &done["sentBytes"]),
        (&json!(2), &json!(16))
    );
    assert_eq!(
        s.instance.store.puts().len(),
        2,
        "the file and the manifest"
    );

    let log = s.run("log maya.test/usbr").await.good();
    let notes: Vec<_> = log
        .lines()
        .map(|l| l.split_whitespace().last().unwrap())
        .collect();
    assert_eq!(notes, ["More", "First"]);
    assert_eq!(
        s.run("log maya.test/usbr --json -n 1")
            .await
            .json()
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let ls = s.run("ls maya.test/usbr").await.good();
    assert_eq!(ls.lines().count(), 3);
    assert_eq!(s.run("ls maya.test/usbr@1").await.good().lines().count(), 2);
    assert_eq!(
        s.run(&format!("ls {pinned} --json"))
            .await
            .json()
            .as_array()
            .unwrap()
            .len(),
        2
    );

    let missing = s.run("info maya.test/nothing").await.bad();
    assert!(
        missing.contains("not found, or you do not have access"),
        "{missing}"
    );
    assert!(
        s.run("info maya.test/usbr@9 --json")
            .await
            .bad()
            .contains(r#"{"error":"#)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn get_and_verify() {
    let s = Setup::new().await;
    s.login().await;
    s.run("publish data --as maya.test/usbr").await.good();
    let out = s.run("get maya.test/usbr").await.good();
    assert!(out.contains("2 files"), "{out}");
    assert_eq!(read(s.file("usbr/2026/big.bin")), sample(100_000));
    // Offline: the directory has all it needs.
    let offline = [
        ("IGLOO_PLC_URL", "http://127.0.0.1:1"),
        ("IGLOO_HANDLE_RESOLVER", "http://127.0.0.1:1"),
    ];
    let out = s.run_with("verify usbr", &offline, "").await.good();
    assert!(out.contains("Verified: 2 of 2 files"), "{out}");
    s.run("verify maya.test/usbr").await.good();

    // Changes are found, and not overwritten.
    fs::write(
        s.file("usbr/flows.csv"),
        "site,flow\nHoover,9.5\nPowell,2.5\n",
    )
    .unwrap();
    let out = s.run("verify usbr").await.bad();
    assert!(out.contains("CHANGED  flows.csv"), "{out}");
    let out = s.run("get maya.test/usbr").await.bad();
    assert!(
        out.contains("flows.csv") && out.contains("--force"),
        "{out}"
    );
    s.run("get maya.test/usbr --force").await.good();
    s.run("verify usbr").await.good();
    fs::remove_file(s.file("usbr/flows.csv")).unwrap();
    let report = s.run("verify usbr --json").await;
    assert!(!report.ok);
    let report: Value = serde_json::from_str(&report.out).unwrap();
    assert_eq!(report["missing"], json!(["flows.csv"]));
    s.run("verify usbr --partial").await.good();

    // Moving to a new version is fine, and names what it leaves behind.
    fs::rename(s.file("data/flows.csv"), s.file("data/moved.csv")).unwrap();
    s.run("publish data --as maya.test/usbr").await.good();
    s.run("get maya.test/usbr@1").await.good();
    let output = s.run("get maya.test/usbr").await;
    assert!(
        output
            .err
            .contains("Left from version 1, and not in this one: flows.csv"),
        "{}",
        output.err
    );
    s.run("verify usbr").await.good();

    // Some files only.
    s.run("get maya.test/usbr --file moved.csv -o some")
        .await
        .good();
    assert!(s.file("some/moved.csv").exists() && !s.file("some/2026").exists());
    s.run("verify some").await.bad();
    s.run("verify some --partial").await.good();
    assert!(
        s.run("get maya.test/usbr --file nope.csv")
            .await
            .bad()
            .contains("nope.csv")
    );

    // What the location serves.
    let out = s.run("verify maya.test/usbr --remote").await.good();
    assert!(
        out.contains("GOOD") && out.contains("2 of 2 files"),
        "{out}"
    );
    let files = s.run("ls maya.test/usbr --json").await.json();
    s.instance
        .store
        .flip(&format!("{ROOT}{}", files[1]["key"].as_str().unwrap()), 0);
    let out = s.run("verify maya.test/usbr --remote").await.bad();
    assert!(out.contains("BAD") && out.contains("moved.csv"), "{out}");
    let out = s.run("get maya.test/usbr -o bad").await.bad();
    assert!(out.contains("does not match the manifest"), "{out}");
    assert!(!s.file("bad/moved.csv").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn cat() {
    let s = Setup::new().await;
    s.login().await;
    fs::write(s.file("data/evil.csv"), "a\n\x1b[2Jx\n").unwrap();
    fs::write(s.file("data/README.md"), "# Hi\n").unwrap();
    s.run("publish data --as maya.test/usbr").await.good();
    let out = s.run("cat maya.test/usbr flows.csv").await.good();
    assert_eq!(out, "site    flow\nHoover   1.5\nPowell   2.5\n");
    let output = s
        .run("cat maya.test/usbr flows.csv --head 1 --columns flow")
        .await;
    assert!(output.err.contains("1 of 2 rows"), "{}", output.err);
    assert_eq!(output.good(), "flow\n 1.5\n");
    let out = s.run("cat maya.test/usbr flows.csv --json").await.good();
    assert_eq!(out.lines().next(), Some(r#"{"site":"Hoover","flow":1.5}"#));
    assert_eq!(
        s.run("cat maya.test/usbr flows.csv --raw")
            .await
            .good()
            .as_bytes(),
        read(s.file("data/flows.csv"))
    );
    assert_eq!(s.run("cat maya.test/usbr README.md").await.good(), "# Hi\n");
    assert_eq!(
        s.run("cat maya.test/usbr evil.csv --all").await.good(),
        "a\n[2Jx\n"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn conflicts_and_refusals() {
    let s = Setup::new().await;
    s.login().await;
    let publish = "publish data --as maya.test/usbr";
    s.instance.rivals.store(1, SeqCst);
    let done = s.run(&format!("{publish} --json")).await.json();
    assert_eq!(done["version"], 2);
    fs::write(s.file("data/x"), "x").unwrap();
    s.instance.rivals.store(2, SeqCst);
    assert!(
        s.run(publish)
            .await
            .bad()
            .contains("another version was published")
    );
    fs::write(s.file("data/y"), "y").unwrap();
    s.instance.read_only.store(true, SeqCst);
    assert!(s.run(publish).await.bad().contains("read-only"));

    // Someone else's name, with this instance.
    let line = format!(
        "publish data --as {READER_HANDLE}/usbr --instance {}",
        s.instance.url
    );
    assert!(s.run(&line).await.bad().contains("belongs to maya.test"));
    assert!(
        s.run("publish data --as maya.test/usbr@3")
            .await
            .bad()
            .contains("without a version")
    );
    let token = [("IGLOO_TOKEN", "igloo_pat_other")];
    assert!(
        s.run_with(publish, &token, "")
            .await
            .bad()
            .contains("did not accept")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn private_datasets() {
    let s = Setup::new().await;
    s.login().await;
    let out = s
        .run("publish data --as maya.test/drafts --private --title Secret")
        .await
        .good();
    assert!(out.contains("(private)"), "{out}");
    let name = "maya.test/drafts";
    let refused = "maya.test/drafts: not found, or you do not have access";
    assert!(s.run("get maya.test/drafts").await.bad().contains(refused));

    // The owner's token shows its history all the same.
    let log = s.run(&format!("log {name} --json")).await.json();
    assert_eq!(log[0]["version"], 1);
    assert!(
        s.run("log maya.test/none")
            .await
            .bad()
            .contains("not found, or")
    );
    fs::write(s.file("data/x"), "x").unwrap();
    let line = format!("publish data --as {name} --dry-run --json");
    assert_eq!(s.run(&line).await.json()["private"], true);
    fs::remove_file(s.file("data/x")).unwrap();

    let login = format!("login {READER_HANDLE} --password-stdin");
    assert!(
        s.run_with(&login, &[], "wrong\n")
            .await
            .bad()
            .contains("Invalid identifier")
    );
    let output = s.run_with(&login, &[], "app-app-app\n").await;
    assert!(output.err.contains("app password"), "{}", output.err);
    s.run_with(&login, &[], &format!("{PASSWORD}\n"))
        .await
        .good();
    let whoami = s.run("whoami --check").await.good();
    assert!(
        whoami.contains(READER_HANDLE) && whoami.contains("publish, share, read"),
        "{whoami}"
    );
    assert!(s.run("get maya.test/drafts").await.bad().contains(refused));

    assert!(
        s.run(&format!("members {name}"))
            .await
            .good()
            .contains("Only you")
    );
    let out = s.run(&format!("share {name} {READER_HANDLE}")).await.good();
    assert!(out.contains("1 person can read"), "{out}");
    s.run(&format!("get {name}")).await.good();
    assert_eq!(read(s.file("drafts/2026/big.bin")), sample(100_000));
    assert!(
        s.run(&format!("info {name}"))
            .await
            .good()
            .contains("private")
    );
    assert_eq!(
        s.run(&format!("log {name} --json"))
            .await
            .json()
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // A private one is found here, labelled, and never asked for elsewhere.
    s.asked.lock().unwrap().clear();
    let found = s.run("search secret --private --json").await.json();
    assert_eq!(found["datasets"][0]["name"], name);
    assert_eq!(found["datasets"][0]["private"], true);
    assert!(
        found["datasets"][0]["latest"]["columns"].is_array(),
        "{found}"
    );
    assert!(s.asked.lock().unwrap().is_empty());

    let out = s
        .run(&format!("unshare {name} {READER_HANDLE}"))
        .await
        .good();
    for part in [
        "no new links from now on",
        "(5 minutes)",
        "(2 hours)",
        "Only you",
    ] {
        assert!(out.contains(part), "{part} is not in {out}");
    }
    let refused_again = s.run(&format!("get {name} -o again")).await.bad();
    assert!(refused_again.contains(refused), "{refused_again}");

    let usage = s.run("cache ls --json").await.json();
    assert!(usage["private"]["files"].as_u64().unwrap() > 0);
    assert_eq!(usage["public"]["files"], 0);
    s.run("cache clear --private").await.good();
    assert_eq!(s.run("cache --json").await.json()["private"]["files"], 0);

    assert!(s.run("logout").await.bad().contains("say what to forget"));
    s.run(&format!("logout {READER_HANDLE}")).await.good();
    s.run("logout").await.good();
    assert!(s.run("whoami").await.good().contains("Nobody is signed in"));
}

#[tokio::test(flavor = "multi_thread")]
async fn search() {
    let s = Setup::new().await;
    let out = s
        .run("search daily flows --column flow --type BIGINT")
        .await
        .good();
    assert!(
        out.contains("cldixon.com/") && !out.contains("[private]"),
        "{out}"
    );
    let asked = s.asked.lock().unwrap().pop().unwrap();
    assert_eq!(asked, "column=flow&limit=20&q=daily flows&type=BIGINT");

    // The user's own private datasets come from their instance.
    s.login().await;
    s.run("publish data --as maya.test/drafts --private --title Secret-flows")
        .await
        .good();
    let out = s.run("search flows").await.good();
    assert!(out.contains("maya.test/drafts  [private]"), "{out}");
    assert!(
        !s.run("search flows --public")
            .await
            .good()
            .contains("drafts")
    );
    // The site is down: say so, and still show what is here.
    let down = [("IGLOO_MAIN_SITE", "http://127.0.0.1:1")];
    let output = s.run_with("search flows", &down, "").await;
    assert!(output.out.contains("drafts"), "{}", output.out);
    assert!(output.bad().contains("could not be searched"));
}

#[tokio::test(flavor = "multi_thread")]
async fn buckets() {
    let s = Setup::new().await;
    s.login().await;
    let keys = [
        ("AWS_ACCESS_KEY_ID", "id"),
        ("AWS_SECRET_ACCESS_KEY", "secret"),
    ];
    let store = &s.instance.store;
    store.put(
        &format!("{ROOT}exports/flows.csv"),
        b"site,flow\nHoover,1.5\n",
    );
    store.put(&format!("{ROOT}exports/deep/big.bin"), &sample(100_000));
    let options = format!("--as maya.test/usbr --endpoint {}", s.instance.store_url);
    let publish = format!("publish s3://{BUCKET}/igloo-root/exports {options}");
    let error = s.run(&publish).await.bad();
    assert!(error.contains("AWS_ACCESS_KEY_ID"), "{error}");

    // The first time there is nothing in the bucket to tell the instance's folder by.
    let error = s.run_with(&publish, &keys, "").await.bad();
    assert!(error.contains("--root"), "{error}");
    assert_eq!(s.instance.versions("usbr"), 0);
    store
        .objects
        .lock()
        .unwrap()
        .retain(|key, _| key.contains("/exports/"));
    let first = format!("{publish} --root igloo-root");
    let plan = s
        .run_with(&format!("{first} --dry-run --json"), &keys, "")
        .await
        .json();
    assert_eq!(plan["summary"]["readFiles"], 2);
    s.run_with(&first, &keys, "").await.good();
    let files = s.run("ls maya.test/usbr --json").await.json();
    assert_eq!(files[1]["key"], "exports/flows.csv");
    assert_eq!(files[1]["path"], "flows.csv");
    s.run("get maya.test/usbr").await.good();
    s.run("verify maya.test/usbr --remote").await.good();

    // Later it is found, and only what changed is read.
    store.put(&format!("{ROOT}exports/new.txt"), b"new");
    let plan = s
        .run_with(&format!("{publish} --dry-run --json"), &keys, "")
        .await
        .json();
    assert_eq!(
        (&plan["version"], &plan["summary"]["readBytes"]),
        (&json!(2), &json!(3))
    );
    assert_eq!(plan["summary"]["reusedFiles"], 2);
    s.run_with(&publish, &keys, "").await.good();
    let same = s.run_with(&publish, &keys, "").await.good();
    assert!(same.contains("Nothing changed since version 2"), "{same}");

    // An instance that says where its bucket is settles the question before anything is read.
    let place = |bucket, prefix| Some(json!({ "bucket": bucket, "prefix": prefix }));
    *s.instance.root.lock().unwrap() = place(BUCKET, "igloo-root");
    s.run_with(&publish, &keys, "").await.good();
    let error = s.run_with(&format!("{publish} --root x"), &keys, "").await;
    assert!(error.bad().contains("leave it out"));
    *s.instance.root.lock().unwrap() = place("other", "");
    let error = s.run_with(&publish, &keys, "").await.bad();
    assert!(error.contains("in s3://other, not in s3://data"), "{error}");

    // A mirror that serves the same.
    let mirror = &s.world.second;
    let url = s.world.locations[1]["url"].as_str().unwrap();
    let line = format!(
        "mirror maya.test/usbr --to s3://copy/a --endpoint {url} --public-url {url}/copy/a"
    );
    let out = s.run_with(&line, &keys, "").await.good();
    assert!(
        out.contains("Copied 3 files") && out.contains(&format!("{url}/copy/a")),
        "{out}"
    );
    assert!(mirror.has("copy/a/exports/deep/big.bin"));
    // It is not announced before it can be read.
    let wrong = line.replace("--public-url ", "--add-location --public-url ") + "/no";
    let error = s.run_with(&wrong, &keys, "").await.bad();
    assert!(error.contains("the copy is made, but"), "{error}");
    let line = format!("{line} --add-location");
    let out = s.run_with(&line, &keys, "").await.good();
    assert!(out.contains("Added "), "{out}");
    let report = s.run("verify maya.test/usbr --remote --json").await.json();
    assert_eq!(report["locations"].as_array().unwrap().len(), 2);
    assert_eq!(report["locations"][1]["goodFiles"], 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn tokens_from_the_environment() {
    // As in a pipeline: nothing saved. A token is a secret, so it does not go to an address that
    // was only found in the owner's record.
    let s = Setup::new().await;
    let publish = "publish data/flows.csv --as maya.test/usbr";
    s.instance.log();
    let error = s.run_with(publish, &[("IGLOO_TOKEN", TOKEN)], "").await;
    let error = error.bad();
    assert!(
        error.contains("IGLOO_INSTANCE") && error.contains(&s.instance.url),
        "{error}"
    );
    assert!(s.instance.log().is_empty(), "not even asked");
    let env = [
        ("IGLOO_TOKEN", TOKEN),
        ("IGLOO_INSTANCE", s.instance.url.as_str()),
    ];
    s.run_with(publish, &env, "").await.good();
    assert_eq!(s.instance.versions("usbr"), 1);
    let file = s.world.dir.path().join("config");
    assert!(!file.exists() || fs::read_dir(file).unwrap().count() == 0);
    let all = s.world.network.records.lock().unwrap().len();
    assert_eq!(all, 3, "instance, dataset, version");
    assert_eq!(HANDLE, "maya.test");
}

#[tokio::test(flavor = "multi_thread")]
async fn edit_and_locations() {
    let s = Setup::new().await;
    s.login().await;
    s.run("publish data --as maya.test/usbr --title Old --tag water")
        .await
        .good();
    fs::write(s.file("README.md"), "# New\n").unwrap();
    let edit = "edit maya.test/usbr --title New --readme README.md";
    s.run(edit).await.good();
    let info = s.run("info maya.test/usbr --json").await.json();
    assert_eq!(info["dataset"]["title"], "New");
    assert_eq!(info["dataset"]["readme"], "# New\n");
    assert_eq!(info["dataset"]["tags"], json!(["water"]));
    assert_eq!(info["version"]["version"], 1);
    // `run` splits at spaces, so this is an empty tag.
    let edited = s.run("edit maya.test/usbr --json --tag ").await.json();
    assert_eq!(edited["dataset"].get("tags"), None);
    assert_eq!(edited["dataset"]["title"], "New");
    let error = s.run("edit maya.test/usbr --tag Not_a_tag").await.bad();
    assert!(error.contains("bad tag"), "{error}");
    assert!(
        s.run("edit maya.test/nope --title x")
            .await
            .bad()
            .contains("no such dataset")
    );

    let own = &s.instance.url;
    let out = s.run("locations maya.test/usbr").await.good();
    assert_eq!(out, format!("{own} (gives out links)\n"));
    let line = "locations maya.test/usbr --add https://pub.example.com/a/ --json";
    let found = s.run(line).await.json();
    let mirror = json!({ "type": "https", "url": "https://pub.example.com/a" });
    assert_eq!(found["locations"][1], mirror);
    let line = "locations maya.test/usbr --type gate --add https://a.com/path";
    assert!(s.run(line).await.bad().contains("an origin without a path"));
    let line = format!("locations maya.test/usbr --remove {own}");
    assert!(s.run(&line).await.bad().contains("always stays"));
    let error = s.run("locations maya.test/usbr --remove https://b.com");
    assert!(error.await.bad().contains("has no location https://b.com"));
    let line = "locations maya.test/usbr --remove https://pub.example.com/a --json";
    let left = s.run(line).await.json();
    assert_eq!(left["locations"].as_array().unwrap().len(), 1);

    // An instance from before all this.
    s.instance.old.store(true, SeqCst);
    assert!(s.run(edit).await.bad().contains("update it"));
    fs::write(s.file("data/x"), "x").unwrap();
    s.run("publish data --as maya.test/usbr").await.good();
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp() {
    let s = Setup::new().await;
    s.login().await;
    let messages = [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": { "name": "test", "version": "0" } } }),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    ];
    let mut command = self::Command::new(env!("CARGO_BIN_EXE_igloo"));
    let env = s.command(&[]);
    command.arg("mcp").env_clear();
    command.envs(env.get_envs().filter_map(|(k, v)| Some((k, v?))));
    command.stdin(Stdio::piped()).stdout(Stdio::piped());
    let mut child = command.spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut lines = std::io::BufRead::lines(std::io::BufReader::new(child.stdout.take().unwrap()));
    for message in messages {
        writeln!(input, "{message}").unwrap();
    }
    let _: String = lines.next().unwrap().unwrap();
    let tools: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    let tools = tools["result"]["tools"].as_array().unwrap();
    let names: Vec<_> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    for name in [
        "describe", "download", "preview", "publish", "search", "share", "unshare",
    ] {
        assert!(names.contains(&name), "{names:?}");
    }
    drop(input);
    assert!(child.wait().unwrap().success());
}

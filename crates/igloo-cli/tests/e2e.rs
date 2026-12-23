//! The `igloo` binary against a real instance, bucket and AT Protocol network. Does nothing unless
//! `IGLOO_E2E=1`; README.md next to this file lists the variables.

use std::{
    fs,
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::Value;

struct Stack {
    dir: tempfile::TempDir,
    instance: String,
    token: String,
    owner: String,
    /// Tells runs apart: published datasets stay.
    run: u64,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn need(name: &str) -> String {
    var(name).unwrap_or_else(|| panic!("IGLOO_E2E=1 needs {name}; see tests/README.md"))
}

impl Stack {
    fn from_env() -> Option<Self> {
        if var("IGLOO_E2E").as_deref() != Some("1") {
            eprintln!("skipped: IGLOO_E2E is not 1");
            return None;
        }
        let since = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        Some(Self {
            dir: tempfile::tempdir().unwrap(),
            instance: need("IGLOO_E2E_INSTANCE"),
            token: need("IGLOO_E2E_TOKEN"),
            owner: need("IGLOO_E2E_OWNER"),
            run: since.as_millis() as u64,
        })
    }

    /// `who` has its own sign-ins and cache, like a computer of its own.
    fn run(&self, who: &str, line: &str, input: &str) -> (bool, String) {
        let home = self.dir.path().join(who);
        let mut child = Command::new(env!("CARGO_BIN_EXE_igloo"))
            .args(line.split(' '))
            .current_dir(self.dir.path())
            .env("IGLOO_KEYCHAIN", "0")
            .env("IGLOO_CONFIG_DIR", home.join("config"))
            .env("IGLOO_CACHE_DIR", home.join("cache"))
            .env_remove("IGLOO_TOKEN")
            .env_remove("IGLOO_INSTANCE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
        let output = child.wait_with_output().unwrap();
        let (out, err) = (
            String::from_utf8(output.stdout).unwrap(),
            String::from_utf8(output.stderr).unwrap(),
        );
        eprintln!("$ {who}: igloo {line}\n{out}{err}");
        for secret in [self.token.as_str(), "X-Amz-Signature"] {
            assert!(
                !out.contains(secret) && !err.contains(secret),
                "leaked a secret"
            );
        }
        let ok = output.status.success();
        (ok, if ok { out } else { out + &err })
    }

    #[track_caller]
    fn good(&self, who: &str, line: &str) -> String {
        let (ok, out) = self.run(who, line, "");
        assert!(ok, "failed: igloo {line}");
        out
    }

    #[track_caller]
    fn bad(&self, who: &str, line: &str) -> String {
        let (ok, out) = self.run(who, line, "");
        assert!(!ok, "should have failed: igloo {line}");
        out
    }

    fn json(&self, who: &str, line: &str) -> Value {
        serde_json::from_str(&self.good(who, &format!("{line} --json"))).unwrap()
    }

    #[track_caller]
    fn login(&self) {
        let line = format!("login --instance {} --token-stdin", self.instance);
        assert!(self.run("owner", &line, &self.token).0);
    }

    fn path(&self, path: &str) -> PathBuf {
        self.dir.path().join(path)
    }
}

/// Bytes that no other run has uploaded.
fn noise(seed: u64, size: usize) -> Vec<u8> {
    let mut state = seed | 1;
    let next = || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state as u8
    };
    std::iter::repeat_with(next).take(size).collect()
}

#[test]
fn public_dataset() {
    let Some(stack) = Stack::from_env() else {
        return;
    };
    stack.login();
    let name = format!("{}/e2e-{}", stack.owner, stack.run);
    fs::create_dir(stack.path("data")).unwrap();
    fs::write(
        stack.path("data/flows.csv"),
        "site,flow\nHoover,1.5\nPowell,2.5\n",
    )
    .unwrap();
    // Over 64 MiB, so that it goes up in parts.
    let big = noise(stack.run, (64 << 20) + 12_345);
    fs::write(stack.path("data/big.bin"), &big).unwrap();

    let publish = format!("publish data --as {name}");
    let plan = stack.json("owner", &format!("{publish} --dry-run"));
    assert_eq!(plan["summary"]["uploadFiles"], 2);
    stack.good("owner", &format!("{publish} --title Flows --note First"));
    fs::write(stack.path("data/more.csv"), "a\n1\n").unwrap();
    let second = stack.json("owner", &publish);
    assert_eq!(second["version"], 2);
    assert_eq!(second["sentBytes"], 4, "only the new file");
    assert!(stack.good("owner", &publish).contains("Nothing changed"));

    // Someone else, without an account.
    let info = stack.json("reader", &format!("info {name}"));
    assert_eq!(info["dataset"]["title"], "Flows");
    assert_eq!(info["private"], false);
    assert_eq!(
        stack
            .json("reader", &format!("log {name}"))
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let rows = stack.good("reader", &format!("cat {name} flows.csv --json"));
    assert_eq!(rows.lines().count(), 2);
    stack.good("reader", &format!("get {name}@1 -o copy"));
    assert!(fs::read(stack.path("copy/big.bin")).unwrap() == big);
    stack.good("reader", &format!("get {name} -o copy"));
    stack.good("reader", "verify copy");
    stack.good("reader", &format!("verify {name} --remote"));
    fs::write(stack.path("copy/flows.csv"), "x").unwrap();
    assert!(stack.bad("reader", "verify copy").contains("CHANGED"));
}

#[test]
fn private_dataset() {
    let Some(stack) = Stack::from_env() else {
        return;
    };
    let (Some(member), Some(password)) =
        (var("IGLOO_E2E_MEMBER"), var("IGLOO_E2E_MEMBER_PASSWORD"))
    else {
        eprintln!("skipped: no IGLOO_E2E_MEMBER and IGLOO_E2E_MEMBER_PASSWORD");
        return;
    };
    stack.login();
    let name = format!("{}/e2e-private-{}", stack.owner, stack.run);
    fs::write(stack.path("a.csv"), format!("a\n{}\n", stack.run)).unwrap();
    stack.good(
        "owner",
        &format!("publish a.csv --as {name} --private --title Quiet"),
    );

    let get = format!("get {name} -o private");
    let refused = "not found, or you do not have access";
    assert!(stack.bad("member", &get).contains(refused));
    let login = format!("login {member} --password-stdin");
    assert!(stack.run("member", &login, &password).0);
    assert!(stack.bad("member", &get).contains(refused));

    stack.good("owner", &format!("share {name} {member}"));
    assert!(
        stack
            .good("owner", &format!("members {name}"))
            .contains(&member)
    );
    stack.good("member", &get);
    stack.good("member", "verify private");
    assert_eq!(
        stack.json("member", &format!("info {name}"))["private"],
        true
    );
    let found = stack.good("member", "search quiet --private");
    assert!(found.contains("[private]"));
    assert!(
        stack
            .good("owner", "search quiet --private")
            .contains("[private]")
    );

    stack.good("owner", &format!("unshare {name} {member}"));
    assert!(
        stack
            .bad("member", &format!("get {name} -o later"))
            .contains(refused)
    );
}

#[test]
fn files_already_in_the_bucket() {
    let Some(stack) = Stack::from_env() else {
        return;
    };
    let (Some(source), Some(endpoint)) = (var("IGLOO_E2E_BUCKET"), var("IGLOO_E2E_S3_ENDPOINT"))
    else {
        eprintln!("skipped: no IGLOO_E2E_BUCKET and IGLOO_E2E_S3_ENDPOINT");
        return;
    };
    stack.login();
    let first = format!("{}/e2e-source-{}", stack.owner, stack.run);
    fs::write(stack.path("b.csv"), format!("b\n{}\n", stack.run)).unwrap();
    stack.good("owner", &format!("publish b.csv --as {first}"));
    // A mirror below the instance's own folder is a handy way to get plain files in there.
    let copy = format!("{}/e2e-copy-{}", source.trim_end_matches('/'), stack.run);
    let mirror = format!("mirror {first} --to {copy} --endpoint {endpoint}");
    stack.good("owner", &mirror);
    assert!(
        stack
            .good("owner", &mirror)
            .contains("1 file already there")
    );

    let root = source
        .trim_start_matches("s3://")
        .split_once('/')
        .map_or("", |(_, root)| root);
    let name = format!("{}/e2e-bucket-{}", stack.owner, stack.run);
    let mut publish = format!("publish {copy}/igloo/v1/blobs --as {name} --endpoint {endpoint}");
    if !root.is_empty() {
        publish += &format!(" --root {root}");
    }
    let plan = stack.json("owner", &format!("{publish} --dry-run"));
    assert_eq!(plan["summary"]["readFiles"], 1);
    stack.good("owner", &publish);
    stack.good("reader", &format!("get {name} -o bucket"));
    stack.good("reader", "verify bucket");
}

#[test]
fn main_site() {
    let Some(stack) = Stack::from_env() else {
        return;
    };
    let Some(site) = var("IGLOO_MAIN_SITE") else {
        eprintln!("skipped: no IGLOO_MAIN_SITE");
        return;
    };
    eprintln!("searching {site}");
    let found = stack.json("reader", "search --public");
    assert!(found["datasets"].is_array());
}

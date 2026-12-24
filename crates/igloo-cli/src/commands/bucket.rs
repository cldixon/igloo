//! Buckets: connecting them, step by step, and looking into them.

use anyhow::{Result, bail};
use igloo_core::{
    Error, Instance,
    api::{
        Access, Bucket as Saved, CheckResult, Connection, CreateBucket, CreateDataset, Provider,
        StepStatus, Suggestion,
    },
    check_slug,
};
use serde_json::json;

use super::day;
use crate::{
    AnswerIsNo, Context,
    cli::{Bucket, BucketAdd},
    commands::manage::sure,
    output::{
        Align::{Left, Right},
        bytes, count, grid, line, note, print, print_json,
    },
    prompt::{Prompt, Terminal},
};

pub async fn run(ctx: &Context, command: Bucket) -> Result<()> {
    let instance = ctx.client.instance(None).await?;
    match command {
        Bucket::Ls => ls(ctx, &instance).await,
        Bucket::Add(args) => add(ctx.json, &instance, *args, &mut Terminal).await,
        Bucket::Browse { bucket, folder } => {
            let folder = match folder.trim_matches('/') {
                "" => String::new(),
                folder => format!("{folder}/"),
            };
            let found = instance.objects(&bucket, &folder).await?;
            if ctx.json {
                return print_json(&found);
            }
            let folders = found.folders.iter();
            let folders = folders.map(|folder| vec![line(folder), String::new(), String::new()]);
            let files = found.files.iter().map(|file| {
                let changed = file.last_modified.as_deref().map_or(String::new(), day);
                vec![line(&file.key), bytes(file.size), changed]
            });
            let rows: Vec<_> = folders.chain(files).collect();
            if rows.is_empty() {
                note("There is nothing here.");
                return Ok(());
            }
            let headings = [("KEY", Left), ("SIZE", Right), ("CHANGED", Left)];
            print(grid(&headings, rows))
        }
        Bucket::Check { bucket } => {
            let result = instance.check_bucket(&bucket).await?;
            if ctx.json {
                print_json(&result)?;
            } else {
                print(steps(&result))?;
            }
            if result.ok {
                Ok(())
            } else {
                Err(AnswerIsNo.into())
            }
        }
        Bucket::Forget {
            bucket,
            datasets,
            yes,
        } => {
            let what = if datasets { " and its datasets" } else { "" };
            sure(yes, &format!("Forget {bucket}{what}? Its files stay."))?;
            match instance.forget_bucket(&bucket, datasets).await {
                Err(error) if error.code() == Some("InUse") && error.hint().is_none() => bail!(
                    "{error} Forget them first with `igloo forget`, or all at once with --datasets"
                ),
                result => result?,
            }
            if ctx.json {
                return print_json(&json!({ "name": bucket }));
            }
            print(format!("Forgot {bucket}{what}. Nothing in it was deleted."))
        }
    }
}

async fn ls(ctx: &Context, instance: &Instance) -> Result<()> {
    let buckets = instance.buckets().await?;
    if ctx.json {
        return print_json(&json!({ "buckets": buckets }));
    }
    if buckets.is_empty() {
        note("No bucket is connected yet. Connect one with `igloo bucket add`.");
        return Ok(());
    }
    let rows = buckets.iter().map(|bucket| {
        let access = match bucket.access {
            Access::Read => "read-only",
            Access::Write => "read and write",
        };
        let state = match &bucket.last_check {
            Some(check) if !check.ok => {
                let problem = check.problem.as_ref();
                problem.map_or("not working".into(), |p| line(&p.message))
            }
            _ => "ok".into(),
        };
        vec![
            line(&bucket.name),
            line(&bucket.provider),
            line(&format!("{}/{}", bucket.bucket, bucket.prefix)),
            access.into(),
            count(bucket.datasets, "dataset"),
            state,
        ]
    });
    let headings = ["NAME", "PROVIDER", "BUCKET", "ACCESS", "USED BY", "STATE"];
    print(grid(&headings.map(|name| (name, Left)), rows.collect()))
}

/// The steps of a check, with what is wrong and what to do.
fn steps(result: &CheckResult) -> String {
    let mut text = String::new();
    for step in &result.steps {
        let what = match &*step.step {
            "reach" => "Reach the service",
            "key" => "Accept the key",
            "bucket" => "Find the bucket",
            "list" => "List files",
            "read" => "Read part of a file",
            "write" => "Add a file",
            other => other,
        };
        let mark = match step.status {
            StepStatus::Pass => "ok",
            StepStatus::Fail => "FAILED",
            StepStatus::Skip => "-",
        };
        text += &format!("  {mark:6}  {}\n", line(what));
        if let Some(problem) = &step.problem {
            text += &format!("          {}\n", line(&problem.message));
            if let Some(hint) = &problem.hint {
                text += &format!("          {}\n", line(hint));
            }
        }
    }
    text
}

struct Service {
    provider: Provider,
    name: &'static str,
    /// How to make the smallest key that works.
    key: &'static str,
}

const SERVICES: [Service; 9] = [
    Service {
        provider: Provider::R2,
        name: "Cloudflare R2",
        key: "In the Cloudflare dashboard, open R2, then Manage API tokens. Make a token with Object \
              Read only, for this bucket.",
    },
    Service {
        provider: Provider::S3,
        name: "Amazon S3",
        key: "In IAM, make a user that may only s3:ListBucket and s3:GetObject on this bucket, and \
              an access key for it.",
    },
    Service {
        provider: Provider::Railway,
        name: "Railway",
        key: "The bucket's Credentials tab has everything asked for here.",
    },
    Service {
        provider: Provider::B2,
        name: "Backblaze B2",
        key: "Under Application Keys, make a key with Read Only access to this bucket.",
    },
    Service {
        provider: Provider::Tigris,
        name: "Tigris",
        key: "Under Access Keys, make a key with the ReadOnly role on this bucket.",
    },
    Service {
        provider: Provider::Spaces,
        name: "DigitalOcean Spaces",
        key: "Under Spaces, Access Keys, make a key with Limited Access: Read on this bucket.",
    },
    Service {
        provider: Provider::Gcs,
        name: "Google Cloud Storage",
        key: "Give a service account Storage Object Viewer on this bucket, then make an HMAC key \
              for it under Settings, Interoperability.",
    },
    Service {
        provider: Provider::Minio,
        name: "MinIO",
        key: "Make an access key with the readonly policy.",
    },
    Service {
        provider: Provider::Other,
        name: "Another S3-compatible service",
        key: "Make a key that can only read this bucket.",
    },
];

/// Fields of a connection that can be asked for again.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Field {
    Where,
    Bucket,
    Key,
}

/// `None` when it was not given and nobody can be asked.
fn given(
    value: Option<String>,
    prompt: &mut dyn Prompt,
    flag: &str,
    question: &str,
    default: Option<&str>,
) -> Result<String> {
    match value.filter(|value| !value.trim().is_empty()) {
        Some(value) => Ok(value.trim().into()),
        None if prompt.is_interactive() => prompt.ask(question, default),
        None => match default {
            Some(default) => Ok(default.into()),
            None => bail!("{flag} is missing"),
        },
    }
}

/// Where the service is, and its region.
fn whereabouts(
    provider: Provider,
    args: &BucketAdd,
    prompt: &mut dyn Prompt,
) -> Result<(Option<String>, Option<String>)> {
    let (endpoint, region) = (args.endpoint.clone(), args.region.clone());
    let auto = || Some(region.clone().unwrap_or_else(|| "auto".into()));
    let mut ask = |question: &str, default| {
        let answer = given(endpoint.clone(), prompt, "--endpoint", question, default)?;
        Ok::<_, anyhow::Error>(with_scheme(&answer))
    };
    Ok(match provider {
        Provider::S3 => {
            let question = "Region of the bucket";
            let region = given(region, prompt, "--region", question, Some("us-east-1"))?;
            (endpoint, Some(region))
        }
        Provider::R2 => {
            let answer = given(
                endpoint,
                prompt,
                "--endpoint",
                "Account ID, or the S3 API address in the bucket's settings",
                None,
            )?;
            let endpoint = if answer.contains('.') {
                with_scheme(&answer)
            } else {
                format!("https://{answer}.r2.cloudflarestorage.com")
            };
            (Some(endpoint), auto())
        }
        Provider::Spaces if endpoint.is_none() => {
            let region = given(region, prompt, "--region", "Region, such as nyc3", None)?;
            (
                Some(format!("https://{region}.digitaloceanspaces.com")),
                Some(region),
            )
        }
        Provider::Gcs => (
            Some(endpoint.unwrap_or_else(|| "https://storage.googleapis.com".into())),
            auto(),
        ),
        Provider::Tigris => (
            Some(ask("Endpoint", Some("https://t3.storage.dev"))?),
            auto(),
        ),
        Provider::Railway => (Some(ask("Endpoint, starting with https://", None)?), auto()),
        Provider::B2 => {
            let endpoint = ask("Endpoint, such as s3.us-west-004.backblazeb2.com", None)?;
            let found = endpoint.split('.').nth(1).map(str::to_owned);
            (Some(endpoint), region.or(found))
        }
        Provider::Minio | Provider::Other | Provider::Spaces => {
            // The check finds out the region where one matters.
            (
                Some(ask("Endpoint, such as https://s3.example.com", None)?),
                region,
            )
        }
    })
}

fn with_scheme(endpoint: &str) -> String {
    let endpoint = endpoint.trim_end_matches('/');
    if endpoint.contains("://") {
        return endpoint.into();
    }
    // The same rule as for instances: http only on this computer and in private networks.
    match endpoint.parse::<igloo_core::Address>() {
        Ok(address) if address.origin().starts_with("http://") => format!("http://{endpoint}"),
        _ => format!("https://{endpoint}"),
    }
}

fn read_secret(args: &BucketAdd, prompt: &mut dyn Prompt) -> Result<String> {
    if args.secret_stdin {
        return Ok(std::io::read_to_string(std::io::stdin())?.trim().into());
    }
    if let Ok(secret) = std::env::var("IGLOO_S3_SECRET_ACCESS_KEY")
        && !secret.trim().is_empty()
    {
        return Ok(secret.trim().into());
    }
    if !prompt.is_interactive() {
        bail!("the secret access key is missing; use IGLOO_S3_SECRET_ACCESS_KEY or --secret-stdin");
    }
    loop {
        let secret = prompt.secret("Secret access key (not shown): ")?;
        if !secret.trim().is_empty() {
            return Ok(secret.trim().into());
        }
    }
}

/// A name for Igloo made from the bucket's.
fn suggested_name(bucket: &str) -> String {
    let name = bucket.to_ascii_lowercase().replace('.', "-");
    let name: String = name.chars().take(64).collect();
    match name.trim_matches(['-', '_']) {
        "" => "main".into(),
        name => name.into(),
    }
}

pub async fn add(
    json: bool,
    instance: &Instance,
    mut args: BucketAdd,
    prompt: &mut dyn Prompt,
) -> Result<()> {
    // Before anything is typed that would be lost.
    instance.buckets().await?;
    let provider = match args.provider {
        Some(provider) => provider,
        None if prompt.is_interactive() => {
            let names = SERVICES.each_ref().map(|service| service.name.to_owned());
            SERVICES[prompt.choose("Where is the bucket?", &names)?].provider
        }
        None => bail!("--provider is missing"),
    };
    let (endpoint, region) = whereabouts(provider, &args, prompt)?;
    let interactive = prompt.is_interactive();
    let bucket = match args.bucket.take() {
        Some(bucket) => Some(bucket),
        None if interactive => {
            let answer = prompt.line("Bucket name (leave empty to choose from a list): ")?;
            Some(answer.trim().to_owned()).filter(|bucket| !bucket.is_empty())
        }
        None => None,
    };
    if interactive
        && args.access_key_id.is_none()
        && let Some(service) = SERVICES.iter().find(|s| s.provider == provider)
    {
        note(format!("\n{}\n", service.key));
    }
    let id = args.access_key_id.take();
    let access_key_id = given(id, prompt, "--access-key-id", "Access key ID", None)?;
    let prefix = args.prefix.as_deref().unwrap_or_default();
    let mut connection = Connection {
        provider,
        endpoint,
        region,
        bucket,
        prefix: match prefix.trim_matches('/') {
            "" => String::new(),
            prefix => format!("{prefix}/"),
        },
        access_key_id,
        secret_access_key: read_secret(&args, prompt)?,
        access: args.access,
    };

    let check = loop {
        note("\nChecking…");
        let check = instance.check_connection(&connection).await?;
        note(steps(&check));
        if connection.bucket.is_none() {
            connection.bucket = check.found.bucket.clone();
        }
        if check.ok && connection.bucket.is_some() {
            break check;
        }
        let buckets = check.buckets.clone().unwrap_or_default();
        if interactive && !buckets.is_empty() {
            let shown: Vec<_> = buckets.iter().map(|bucket| line(bucket)).collect();
            let chosen = prompt.choose("This key can see these buckets. Which one?", &shown)?;
            connection.bucket = Some(buckets[chosen].clone());
            continue;
        }
        if !interactive {
            if json {
                print_json(&check)?;
            } else if !buckets.is_empty() {
                let names: Vec<_> = buckets.iter().map(|bucket| line(bucket)).collect();
                note(format!(
                    "Say which bucket with --bucket: {}",
                    names.join(", ")
                ));
            }
            return Err(AnswerIsNo.into());
        }
        let problem = check.steps.iter().find_map(|step| step.problem.as_ref());
        let field = match problem.map(|problem| &*problem.code) {
            Some("Unreachable" | "WrongEndpoint" | "WrongRegion") => Field::Where,
            Some("NoSuchBucket") => Field::Bucket,
            None => Field::Bucket,
            Some(_) => Field::Key,
        };
        let question = match field {
            Field::Where => "Try another address?",
            Field::Bucket => "Try another bucket name?",
            Field::Key => "Try another key?",
        };
        if !prompt.confirm(question)? {
            bail!("nothing was saved");
        }
        match field {
            Field::Where => {
                (args.endpoint, args.region) = (None, None);
                (connection.endpoint, connection.region) = whereabouts(provider, &args, prompt)?;
            }
            Field::Bucket => connection.bucket = Some(prompt.ask("Bucket name", None)?),
            Field::Key => {
                connection.access_key_id = prompt.ask("Access key ID", None)?;
                let secret = prompt.secret("Secret access key (not shown): ")?;
                connection.secret_access_key = secret.trim().into();
            }
        }
    };

    // With what the check corrected.
    connection.region = Some(check.found.region.clone());
    if let Some(endpoint) = &check.found.endpoint {
        connection.endpoint = Some(endpoint.clone());
    }
    let suggestion = suggested_name(connection.bucket.as_deref().unwrap_or_default());
    let question = "What to call it in Igloo";
    let name = given(
        args.name.take(),
        prompt,
        "--name",
        question,
        Some(&suggestion),
    )?;
    let new = CreateBucket { name, connection };
    let saved = match instance.create_bucket(&new).await {
        Err(Error::Api {
            check: Some(check), ..
        }) => {
            note(steps(&check));
            bail!("the check failed, so nothing was saved");
        }
        result => result?,
    };
    let access = match saved.access {
        Access::Read => "Igloo only reads it.",
        Access::Write => "Igloo can add files to it, and never deletes any.",
    };
    if let Some(rule) = &check.cors_rule {
        let rule = serde_json::to_string_pretty(rule)?;
        note(format!(
            "To upload from the console too, add this CORS rule to the bucket:\n{rule}"
        ));
    }
    let found = instance.suggestions(&saved.name).await;
    let found = found.map(|found| found.suggestions).unwrap_or_default();
    if json {
        return print_json(&json!({ "bucket": saved, "suggestions": found }));
    }
    print(format!("Connected {}. {access}", line(&saved.name)))?;
    offer(instance, &saved, found, prompt).await
}

/// Offer to make datasets of the folders that look like some.
async fn offer(
    instance: &Instance,
    bucket: &Saved,
    found: Vec<Suggestion>,
    prompt: &mut dyn Prompt,
) -> Result<()> {
    let found: Vec<_> = found.into_iter().filter(|s| s.dataset.is_none()).collect();
    let command = format!(
        "igloo add <name> --bucket {} --folder <folder>",
        bucket.name
    );
    if found.is_empty() {
        note(format!("Make a dataset of a folder with `{command}`."));
        return Ok(());
    }
    note("\nThese folders look like datasets:");
    let rows = found.iter().enumerate().map(|(at, folder)| {
        let more = if folder.partial { "over " } else { "" };
        let place = match &*folder.prefix {
            "" => "(the whole bucket)".into(),
            prefix => line(prefix),
        };
        vec![
            (at + 1).to_string(),
            place,
            format!("{more}{}", count(folder.files, "file")),
            bytes(folder.bytes),
            line(&folder.formats.join(", ")),
        ]
    });
    let headings = [
        ("", Right),
        ("FOLDER", Left),
        ("FILES", Left),
        ("SIZE", Right),
        ("FORMATS", Left),
    ];
    note(grid(&headings, rows.collect()));
    if !prompt.is_interactive() {
        note(format!("Add one with `{command}`."));
        return Ok(());
    }
    let chosen = loop {
        let question = "Which to add, as private datasets? Numbers such as 1,3 or all or none";
        let answer = prompt.ask(question, Some("none"))?;
        match numbers(&answer, found.len()) {
            Some(chosen) => break chosen,
            None => note(format!("Enter numbers from 1 to {}.", found.len())),
        }
    };
    for at in chosen {
        let folder = &found[at];
        let slug = if check_slug(&folder.slug).is_ok() {
            folder.slug.clone()
        } else {
            prompt.ask(&format!("A name for {}", line(&folder.prefix)), None)?
        };
        let new = CreateDataset {
            slug,
            bucket: bucket.name.clone(),
            prefix: folder.prefix.clone(),
            ..Default::default()
        };
        match instance.create_dataset(&new).await {
            Ok(made) => print(format!("Added {}", instance.page(&made.dataset.slug, "")))?,
            // The others may still work.
            Err(error) => note(line(&format!("{}: {error}", folder.prefix))),
        }
    }
    Ok(())
}

/// `1,3-5`, `all` or `none`, as indices.
fn numbers(text: &str, len: usize) -> Option<Vec<usize>> {
    match text.trim().to_ascii_lowercase().as_str() {
        "all" => return Some((0..len).collect()),
        "none" => return Some(vec![]),
        _ => {}
    }
    let mut chosen = std::collections::BTreeSet::new();
    for part in text.split([',', ' ']).filter(|part| !part.is_empty()) {
        let (from, to) = part.split_once('-').unwrap_or((part, part));
        let (from, to): (usize, usize) = (from.parse().ok()?, to.parse().ok()?);
        if from == 0 || from > to || to > len {
            return None;
        }
        chosen.extend(from - 1..to);
    }
    Some(chosen.into_iter().collect())
}

#[cfg(test)]
#[path = "../../../igloo-core/tests/common/mod.rs"]
mod common;

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use clap::Parser;
    use igloo_core::{Client, SignIns, Token};

    use super::{
        common::{Seen, TOKEN, fixture},
        *,
    };
    use crate::cli::{Cli, Command};

    /// Answers with what was prepared, and keeps the questions.
    struct Script(VecDeque<&'static str>, Vec<String>);

    impl Prompt for Script {
        fn line(&mut self, question: &str) -> Result<String> {
            self.1.push(question.into());
            let Some(answer) = self.0.pop_front() else {
                bail!("no answer left for {question:?}");
            };
            Ok(answer.into())
        }
        fn secret(&mut self, question: &str) -> Result<String> {
            assert!(question.contains("not shown"));
            self.line(question)
        }
        fn is_interactive(&self) -> bool {
            true
        }
    }

    fn arguments(extra: &[&str]) -> BucketAdd {
        let all = [&["igloo", "bucket", "add"], extra].concat();
        match Cli::parse_from(all).command {
            Some(Command::Bucket(Bucket::Add(args))) => *args,
            _ => unreachable!(),
        }
    }

    async fn connect(server: &common::Instance) -> Instance {
        let dir = std::env::temp_dir().join("igloo-no-sign-ins");
        let address = server.url.parse().unwrap();
        let token = Token::new(TOKEN).unwrap();
        let client = Client::new(SignIns::new(dir, false)).unwrap();
        client.anonymous(address).with_token(token)
    }

    #[tokio::test]
    async fn asks_checks_corrects_and_adds() {
        let server = common::Instance::start().await;
        let mut wrong_key = fixture("check.fail");
        wrong_key.as_object_mut().unwrap().remove("buckets");
        wrong_key["steps"] = json!([{ "step": "key", "status": "fail",
            "problem": { "code": "BadSecret", "message": "The secret is wrong." } }]);
        let checks = vec![wrong_key, fixture("check.fail"), fixture("check.pass")];
        *server.checks.lock().unwrap() = checks;
        let answers = [
            "1", "abc", "", "key-id", "wrong", "y", "key-id-2", "right", "1", "", "0", "1",
        ];
        let mut script = Script(answers.into(), vec![]);
        let instance = connect(&server).await;
        add(false, &instance, arguments(&[]), &mut script)
            .await
            .unwrap();
        assert!(script.0.is_empty(), "{:?}", script.0);

        let posts = server.requests("POST");
        let bodies = |path: &str| -> Vec<_> {
            let found = posts.iter().filter(|r| r.path == path);
            found.map(Seen::json).collect()
        };
        let checked = bodies("/api/v1/buckets/check");
        assert_eq!(checked.len(), 3);
        assert_eq!(
            checked[0],
            json!({ "provider": "r2", "endpoint": "https://abc.r2.cloudflarestorage.com",
                    "region": "auto", "prefix": "", "accessKeyId": "key-id",
                    "secretAccessKey": "wrong", "access": "read" })
        );
        assert_eq!(
            checked[2]["bucket"], "data-repo",
            "the one that was offered"
        );
        let saved = &bodies("/api/v1/buckets")[0];
        assert_eq!(saved["name"], "data-repo");
        assert_eq!(saved["secretAccessKey"], "right");
        // `flows/` is a dataset already, so the only one offered is the other.
        assert_eq!(
            bodies("/api/v1/datasets"),
            [
                json!({ "slug": "old-data", "bucket": "data-repo", "prefix": "Old Data/",
                     "public": false })
            ]
        );
    }

    #[tokio::test]
    async fn giving_up_saves_nothing() {
        let server = common::Instance::start().await;
        let mut check = fixture("check.fail");
        check.as_object_mut().unwrap().remove("buckets");
        *server.checks.lock().unwrap() = vec![check];
        let args = [
            "--provider",
            "s3",
            "--region",
            "eu-west-1",
            "--bucket",
            "x",
            "--access-key-id",
            "k",
        ];
        let mut script = Script(["secret", "n"].into(), vec![]);
        let result = add(
            false,
            &connect(&server).await,
            arguments(&args),
            &mut script,
        )
        .await;
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("nothing was saved")
        );
        assert!(script.1.last().unwrap().contains("another bucket name"));
        assert!(server.buckets.lock().unwrap().is_empty());
    }

    #[test]
    fn secrets_are_not_arguments() {
        for wrong in ["--secret", "--secret-access-key"] {
            assert!(Cli::try_parse_from(["igloo", "bucket", "add", wrong, "x"]).is_err());
        }
    }

    #[test]
    fn small_things() {
        assert_eq!(numbers("1, 3-4", 4), Some(vec![0, 2, 3]));
        assert_eq!(numbers("all", 2), Some(vec![0, 1]));
        for wrong in ["0", "5", "3-1", "x"] {
            assert_eq!(numbers(wrong, 4), None, "{wrong}");
        }
        assert_eq!(suggested_name("My.Bucket-"), "my-bucket");
        assert_eq!(with_scheme("s3.example.com/"), "https://s3.example.com");
        assert_eq!(with_scheme("localhost:9000"), "http://localhost:9000");
    }
}

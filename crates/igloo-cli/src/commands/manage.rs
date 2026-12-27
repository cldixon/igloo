//! Changing datasets: `put`, `share`, `add`, `edit` and `forget`.

use anyhow::{Context as _, Result, bail};
use igloo_core::{
    Place,
    api::{CreateDataset, CreateShare, UpdateDataset},
    check_slug, collect_files,
};
use serde_json::json;

use super::day;
use crate::{
    Context,
    cli::{Add, Edit, Forget, Meta, Put, Share},
    output::{Align::Left, bytes, count, grid, line, note, print, print_json},
    progress::Bar,
    prompt::{Prompt, Terminal},
};

pub async fn put(ctx: &Context, args: Put) -> Result<()> {
    let slug = args.name.slug()?;
    let to = match (&*args.name.path, &args.to) {
        ("", to) => to.clone().unwrap_or_default(),
        (path, None) => path.into(),
        (_, Some(_)) => bail!("give the folder once, after the name or with --to"),
    };
    let files = collect_files(&args.files, &to)?;
    if files.is_empty() {
        bail!("there are no files to upload");
    }
    let instance = ctx.client.instance(args.name.instance.as_ref()).await?;
    let bar = Bar::new("Uploading");
    let uploaded = instance.upload(slug, &files, args.overwrite, &bar).await;
    drop(bar);
    match uploaded {
        Err(error) if error.code() == Some("FileExists") => {
            bail!("{error} Use --overwrite to replace what is there.")
        }
        uploaded => uploaded?,
    };
    if ctx.json {
        let files = files.iter().map(|file| {
            let url = instance.page(slug, &file.path);
            json!({ "path": file.path, "size": file.size, "url": url.as_str() })
        });
        return print_json(&json!({ "files": files.collect::<Vec<_>>() }));
    }
    let total = files.iter().map(|file| file.size).sum();
    print(format!(
        "Uploaded {} ({}) to {slug}",
        count(files.len() as u64, "file"),
        bytes(total)
    ))
}

pub async fn share(ctx: &Context, args: Share) -> Result<()> {
    let address = args.name.as_ref().and_then(|name| name.instance.as_ref());
    let instance = ctx.client.instance(address).await?;
    if let Some(id) = args.revoke {
        instance.revoke_share(&id).await?;
        if ctx.json {
            return print_json(&json!({ "id": id }));
        }
        return print("Revoked. The link does not work any more.");
    }
    let place = args.name.context("name the dataset to share")?;
    let slug = place.slug()?;
    if args.list {
        let shares = instance.shares(slug).await?;
        if ctx.json {
            return print_json(&json!({ "shares": shares }));
        }
        if shares.is_empty() {
            note("There are no share links.");
            return Ok(());
        }
        let rows = shares.iter().map(|share| {
            let optional = |text: &Option<String>| text.as_deref().map_or(String::new(), line);
            let used = share.last_used_at.as_deref();
            vec![
                line(&share.id),
                optional(&share.name),
                share.path.as_deref().map_or("everything".into(), line),
                day(&share.expires_at),
                used.map_or("never".into(), day),
            ]
        });
        let headings = ["ID", "NAME", "WHAT", "EXPIRES", "LAST USED"].map(|name| (name, Left));
        return print(grid(&headings, rows.collect()));
    }
    let path = match (&*place.path, args.file) {
        ("", file) => file,
        (path, None) => Some(path.into()),
        (_, Some(_)) => bail!("name the file once"),
    };
    let new = CreateShare {
        name: args.label,
        path,
        days: args.days,
    };
    let made = instance.create_share(slug, &new).await?;
    if ctx.json {
        return print_json(&made);
    }
    print(line(&made.url))?;
    note(format!(
        "Works until {} for anyone who has it. This is the only time it is shown. To revoke it: igloo share --revoke {}",
        day(&made.share.expires_at),
        line(&made.share.id)
    ));
    Ok(())
}

/// Text for a field: not given, cleared, or new.
fn change(text: Option<String>) -> Option<Option<String>> {
    text.map(|text| Some(text).filter(|text| !text.trim().is_empty()))
}

/// What was given of a dataset's description.
fn changes(meta: Meta) -> Result<UpdateDataset> {
    let readme = match meta.readme {
        None => None,
        Some(path) if path.as_os_str() == "-" => Some(std::io::read_to_string(std::io::stdin())?),
        Some(path) if path.as_os_str().is_empty() => Some(String::new()),
        Some(path) => {
            let text = std::fs::read_to_string(&path);
            Some(text.with_context(|| path.display().to_string())?)
        }
    };
    let tags = meta.tags.map(|tags| {
        let tags = tags.split(',').map(str::trim);
        let tags: Vec<String> = tags.filter(|t| !t.is_empty()).map(str::to_owned).collect();
        Some(tags).filter(|tags| !tags.is_empty())
    });
    Ok(UpdateDataset {
        title: change(meta.title),
        description: change(meta.description),
        license: change(meta.license),
        tags,
        readme: change(readme),
        ..Default::default()
    })
}

pub async fn add(ctx: &Context, args: Add) -> Result<()> {
    let place = args.name.without_path()?;
    let instance = ctx.client.instance(place.instance.as_ref()).await?;
    let bucket = match args.bucket {
        Some(bucket) => bucket,
        None => match &*instance.buckets().await? {
            [only] => only.name.clone(),
            [] => bail!("there is no bucket yet; connect one with `igloo bucket add`"),
            some => {
                let names: Vec<_> = some.iter().map(|bucket| line(&bucket.name)).collect();
                bail!("say which bucket with --bucket: {}", names.join(", "));
            }
        },
    };
    let prefix = match (
        args.folder.as_deref().map(|f| f.trim_matches('/')),
        args.file,
    ) {
        (_, Some(file)) => file,
        (None | Some(""), None) => String::new(),
        (Some(folder), None) => format!("{folder}/"),
    };
    let meta = changes(args.meta)?;
    let new = CreateDataset {
        slug: place.slug()?.into(),
        bucket,
        prefix,
        title: meta.title.flatten(),
        description: meta.description.flatten(),
        license: meta.license.flatten(),
        tags: meta.tags.flatten(),
        readme: meta.readme.flatten(),
        public: args.public,
    };
    let made = instance.create_dataset(&new).await?;
    if ctx.json {
        return print_json(&made);
    }
    let access = if made.dataset.public {
        "Anyone can read it."
    } else {
        "It is private."
    };
    let url = instance.page(&made.dataset.slug, "");
    print(format!("Added {url}. {access}"))
}

pub async fn edit(ctx: &Context, args: Edit) -> Result<()> {
    let place = args.name.without_path()?;
    if let Some(slug) = &args.rename {
        check_slug(slug)?;
    }
    let update = UpdateDataset {
        slug: args.rename,
        public: match (args.public, args.private) {
            (true, _) => Some(true),
            (_, true) => Some(false),
            _ => None,
        },
        ..changes(args.meta)?
    };
    let instance = ctx.client.instance(place.instance.as_ref()).await?;
    let changed = instance.update_dataset(place.slug()?, &update).await?;
    if ctx.json {
        return print_json(&changed);
    }
    print(format!(
        "Changed {}",
        instance.page(&changed.dataset.slug, "")
    ))?;
    if update.public == Some(true) {
        note("Anyone can read it now.");
    }
    Ok(())
}

/// Ask before something is forgotten, or refuse when nobody can answer.
pub fn sure(yes: bool, question: &str) -> Result<()> {
    if yes {
        return Ok(());
    }
    if !Terminal.is_interactive() {
        bail!("this asks first; add --yes to go ahead");
    }
    if !Terminal.confirm(question)? {
        bail!("nothing was changed");
    }
    Ok(())
}

pub async fn forget(ctx: &Context, args: Forget) -> Result<()> {
    let place: Place = args.name.without_path()?;
    let slug = place.slug()?;
    let instance = ctx.client.instance(place.instance.as_ref()).await?;
    sure(
        args.yes,
        &format!(
            "Forget {}/{slug}, with its description and share links? Its files stay.",
            instance.address()
        ),
    )?;
    instance.forget_dataset(slug).await?;
    if ctx.json {
        return print_json(&json!({ "slug": slug }));
    }
    print(format!("Forgot {slug}. Its files are still in the bucket."))
}

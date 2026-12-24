//! `login`, `logout` and `whoami`.

use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use igloo_core::{
    Address, Error, Kept, Token,
    api::{DeviceRequest, InstanceInfo, You},
};
use serde_json::json;

use crate::{
    AnswerIsNo, Context,
    cli::Login,
    output::{line, note, print, print_json},
    prompt::{Prompt as _, Terminal},
};

pub async fn login(ctx: &Context, args: Login) -> Result<()> {
    let instance = ctx.client.anonymous(args.address.clone());
    let (token, info) = match args.token {
        true => {
            let token = if Terminal.is_interactive() {
                Terminal.secret("Token (not shown): ")?
            } else {
                std::io::read_to_string(std::io::stdin())?
            };
            let token = Token::new(token)?;
            let info = instance.with_token(token.clone()).info().await?;
            (token, info)
        }
        false => {
            // First, so that a wrong address is found before a browser opens.
            instance.info().await?;
            let host = gethostname::gethostname().to_string_lossy().into_owned();
            let host = host.split('.').next().unwrap_or_default();
            let request = DeviceRequest {
                client: line(&format!("igloo on {host}"))
                    .chars()
                    .take(100)
                    .collect(),
                scope: args.scope,
            };
            let start = instance.start_device(&request).await?;
            let url = line(&start.url);
            if !url.starts_with("https://") && !url.starts_with("http://") {
                bail!("{} gave no address to sign in at", args.address);
            }
            note(format!(
                "Open this address to sign in:\n\n  {url}\n\nand check that it shows this code: {}\n",
                line(&start.user_code)
            ));
            if !args.no_browser && has_browser() {
                let _ = open::that_detached(&url);
            }
            wait(&instance, &start).await?
        }
    };
    let You::Token { scope, .. } = &info.you else {
        bail!("{} does not know this token", args.address);
    };
    let kept = ctx.client.sign_ins().save(&args.address, &token).await?;
    if ctx.json {
        return print_json(&json!({ "address": args.address.origin(), "info": info }));
    }
    print(format!(
        "Signed in to {} ({}) with the {scope} scope.",
        args.address,
        line(&info.name)
    ))?;
    if let Kept::File(path) = kept {
        note(format!(
            "There is no keychain here, so the token is in {}, which only you can read.",
            path.display()
        ));
    }
    Ok(())
}

/// Whether a browser would open where the user is. Not over SSH.
fn has_browser() -> bool {
    let set = |name| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    let remote = set("SSH_CONNECTION") || set("SSH_TTY") || set("CI");
    let screen = !cfg!(target_os = "linux") || set("DISPLAY") || set("WAYLAND_DISPLAY");
    !remote && screen
}

async fn wait(
    instance: &igloo_core::Instance,
    start: &igloo_core::api::DeviceStart,
) -> Result<(Token, InstanceInfo)> {
    let until = Instant::now() + Duration::from_secs(start.expires_in.clamp(10, 3600));
    let mut interval = Duration::from_secs(start.interval.min(60));
    while Instant::now() < until {
        tokio::time::sleep(interval).await;
        match instance.poll_device(start).await {
            Ok(None) => {}
            Ok(Some(done)) => return Ok((Token::new(done.token)?, done.info)),
            Err(error) => match error.code() {
                Some("Denied") => bail!("the sign-in was denied"),
                Some("Expired") => break,
                // A laptop that slept, or a slow network: the answer can still come.
                Some("Failed") => interval += Duration::from_secs(1),
                None if matches!(error, Error::Network { .. } | Error::RateLimited { .. }) => {
                    interval += Duration::from_secs(1);
                }
                _ => return Err(error.into()),
            },
        }
    }
    bail!("nobody allowed the sign-in in time; run the command again")
}

pub async fn logout(ctx: &Context, address: Option<Address>) -> Result<()> {
    let address = match address {
        Some(address) => address,
        None => match ctx.client.default_address().await? {
            Some(address) => address,
            None => bail!("you are not signed in anywhere"),
        },
    };
    if !ctx.client.sign_ins().remove(&address).await? {
        bail!("you are not signed in to {address}");
    }
    if ctx.json {
        return print_json(&json!({ "address": address.origin() }));
    }
    print(format!("Signed out of {address}."))?;
    note("The token is gone from this computer. To revoke it too, use the instance's console.");
    Ok(())
}

pub async fn whoami(ctx: &Context) -> Result<()> {
    let default = ctx.client.default_address().await?;
    let mut all = ctx.client.sign_ins().instances().await?;
    if let Some(default) = &default {
        // From `--instance` or `IGLOO_INSTANCE`, maybe not a saved one.
        all.retain(|address| address != default);
        all.insert(0, default.clone());
    }
    if all.is_empty() {
        if ctx.json {
            print_json(&json!({ "instances": [] }))?;
        } else {
            note("Not signed in. Use `igloo login data.example.com`.");
        }
        return Err(AnswerIsNo.into());
    }
    let mut found = Vec::new();
    for address in &all {
        let info = async { ctx.client.instance(Some(address)).await?.info().await };
        found.push((address, info.await));
    }
    if ctx.json {
        let instances = found.iter().map(|(address, info)| match info {
            Ok(info) => json!({ "address": address.origin(), "info": info }),
            Err(error) => json!({ "address": address.origin(), "problem": error.to_string() }),
        });
        return print_json(&json!({ "instances": instances.collect::<Vec<_>>() }));
    }
    for (at, (address, info)) in found.iter().enumerate() {
        let mark = if at == 0 && found.len() > 1 {
            " (default)"
        } else {
            ""
        };
        let about = match info {
            Ok(info) => {
                let you = match &info.you {
                    You::Anyone => "not signed in".into(),
                    You::Owner => "the owner".into(),
                    You::Token {
                        name,
                        scope,
                        datasets,
                    } => {
                        let only = match &**datasets {
                            [all] if all == "*" => String::new(),
                            some => format!(", only {}", some.join(", ")),
                        };
                        format!("{scope} scope{only}, as \"{name}\"")
                    }
                };
                line(&format!("{}: {you}", info.name))
            }
            Err(error) => {
                let hint = error.hint().map(|h| format!(" {h}")).unwrap_or_default();
                line(&format!("{error}{hint}"))
            }
        };
        print(format!("{address}{mark}\n  {about}"))?;
    }
    Ok(())
}

//! `login`, `logout` and `whoami`.

use std::io::{self, IsTerminal, Read};

use anyhow::{Context as _, Result, bail};
use igloo_core::{
    auth::{Account, AccountKind, FindInstance, Kept, SavedInstance, SignedIn},
    name::Authority,
    publish::{Action, WhoAmI as Who},
};
use serde_json::json;

use crate::cli::{Login, Logout, WhoAmI};
use crate::context::Context;
use crate::output::{line, note, print, print_json};

pub async fn login(ctx: &Context, args: Login) -> Result<()> {
    if let Some(url) = &args.instance {
        let token = if args.token_stdin {
            read_secret("the publishing token")?
        } else {
            args.token.filter(|token| !token.is_empty()).with_context(|| {
                format!(
                    "make a token in the console of {url}, then pass it to `igloo login --instance \
                     {url} --token-stdin`"
                )
            })?
        };
        let (who, kept) = ctx.auth.login_instance(url, &token).await?;
        if ctx.json {
            return print_json(&json!({ "instance": url, "who": who }));
        }
        print(format!("Saved the token {}", describe_token(&who)))?;
        say_where(&kept);
        return Ok(());
    }

    let handle = args.handle.context("give a handle to sign in with")?;
    let signed_in = if args.password_stdin {
        let password = read_secret(&format!("the password of {handle}"))?;
        ctx.auth.login_password(&handle, &password).await?
    } else {
        let pending = ctx.auth.begin_oauth(&handle).await?;
        let opened = !args.no_browser && open::that_detached(pending.url()).is_ok();
        note(format!(
            "{} to sign in as {handle}:\n\n  {}\n\nWaiting for your browser. It has to be on this \
             computer; elsewhere, use --password-stdin.",
            if opened {
                "Your browser should open. If not, open this page"
            } else {
                "Open this page"
            },
            pending.url()
        ));
        pending.finish().await?
    };
    let SignedIn {
        account,
        kept,
        app_password,
    } = signed_in;
    if ctx.json {
        print_json(&json!({ "account": account, "appPassword": app_password }))?;
    } else {
        print(format!("Signed in as {handle} ({}).", account.did))?;
    }
    if app_password {
        note(
            "Warning: that was an app password. Servers do not let those read private datasets. \
             Sign in with your browser, or with the account's own password.",
        );
    }
    say_where(&kept);
    Ok(())
}

fn say_where(kept: &Kept) {
    match kept {
        Kept::Keychain => note("It is kept in this computer's keychain."),
        Kept::File(path) => note(format!(
            "This computer has no usable keychain, so it is kept unencrypted in {}, which only \
             your user can read. `igloo logout` deletes it.",
            path.display()
        )),
    }
}

fn read_secret(what: &str) -> Result<String> {
    if io::stdin().is_terminal() {
        note(format!(
            "Paste {what}, press Enter, then Ctrl-D. It will be visible."
        ));
    }
    let mut secret = String::new();
    io::stdin().take(64 * 1024).read_to_string(&mut secret)?;
    // Only the line break: a password may end with a space.
    let secret = secret.trim_end_matches(['\n', '\r']);
    if secret.is_empty() {
        bail!("expected {what} on standard input, and got nothing");
    }
    Ok(secret.into())
}

fn describe_token(who: &Who) -> String {
    let owner = who
        .handle
        .as_ref()
        .map_or(who.owner.to_string(), |handle| handle.to_string());
    let actions: Vec<_> = who
        .token
        .actions
        .iter()
        .map(|action| match action {
            Action::Publish => "publish",
            Action::Share => "share",
            Action::Read => "read",
        })
        .collect();
    let datasets = if who.token.datasets.iter().any(|name| name == "*") {
        "every dataset".into()
    } else {
        who.token.datasets.join(", ")
    };
    let expires = who.token.expires_at.as_ref();
    line(&format!(
        "{:?}: it may {} {datasets} of {owner}{}{}",
        who.token.name,
        actions.join(", "),
        expires.map_or(String::new(), |at| format!(", until {at}")),
        if who.read_only {
            "; the instance's bucket is read-only"
        } else {
            ""
        },
    ))
}

pub async fn logout(ctx: &Context, args: Logout) -> Result<()> {
    let store = ctx.auth.store();
    let (accounts, instances) = (store.accounts().await?, store.instances().await?);
    let (accounts, instances): (Vec<Account>, Vec<SavedInstance>) = if args.all {
        (accounts, instances)
    } else if let Some(url) = &args.instance {
        let find = FindInstance::Url(url.clone());
        let found = instances.into_iter().filter(|saved| find.matches(saved));
        let found: Vec<_> = found.collect();
        if found.is_empty() {
            bail!("there is no saved token for {url}");
        }
        (vec![], found)
    } else if let Some(who) = &args.account {
        let is_it = |account: &Account| match who {
            Authority::Did(did) => account.did == *did,
            Authority::Handle(handle) => account.handle.as_ref() == Some(handle),
        };
        let found: Vec<_> = accounts.into_iter().filter(is_it).collect();
        if found.is_empty() {
            bail!("{who} is not signed in");
        }
        (found, vec![])
    } else {
        match (accounts.len(), instances.len()) {
            (0, 0) => bail!("nobody is signed in"),
            (1, 0) | (0, 1) => (accounts, instances),
            _ => bail!(
                "say what to forget: a handle, --instance <url>, or --all; `igloo whoami` lists \
                 them"
            ),
        }
    };
    let mut done = Vec::new();
    for account in &accounts {
        ctx.auth.logout(account).await?;
        done.push(account_name(account));
    }
    for saved in &instances {
        store.remove_instance(&saved.url).await?;
        done.push(saved.url.clone());
    }
    if ctx.json {
        return print_json(&json!({ "forgotten": done }));
    }
    print(format!("Forgot {}.", done.join(", ")))?;
    if !instances.is_empty() {
        note(
            "The token itself still works. Revoke it in the instance's console if it is not needed.",
        );
    }
    if !accounts.is_empty() {
        note("Private data may still be in the cache: `igloo cache clear --private` deletes it.");
    }
    Ok(())
}

fn account_name(account: &Account) -> String {
    account
        .handle
        .as_ref()
        .map_or(account.did.to_string(), |handle| handle.to_string())
}

pub async fn whoami(ctx: &Context, args: WhoAmI) -> Result<()> {
    let store = ctx.auth.store();
    let (accounts, instances) = (store.accounts().await?, store.instances().await?);
    let mut checked = Vec::new();
    for saved in &instances {
        let result = if args.check {
            let instance = ctx
                .auth
                .instance(&FindInstance::Url(saved.url.clone()))
                .await?;
            match instance {
                Some(instance) => Some(instance.whoami().await),
                None => None,
            }
        } else {
            None
        };
        checked.push((saved, result));
    }
    if ctx.json {
        let instances: Vec<_> = checked
            .iter()
            .map(|(saved, result)| {
                let mut value = json!(saved);
                match result {
                    Some(Ok(who)) => value["who"] = json!(who),
                    Some(Err(error)) => value["error"] = error.to_string().into(),
                    None => {}
                }
                value
            })
            .collect();
        return print_json(&json!({ "accounts": accounts, "instances": instances }));
    }
    if accounts.is_empty() && instances.is_empty() {
        return print(
            "Nobody is signed in. Published datasets need no account.\n\
             `igloo login <handle>` is for reading private ones, `igloo login --instance <url>` \
             for publishing.",
        );
    }
    let mut text = String::new();
    for (at, account) in accounts.iter().enumerate() {
        text += &format!(
            "{} ({}), signed in with {}{}\n",
            account_name(account),
            account.did,
            match account.kind {
                AccountKind::Password => "a password",
                AccountKind::OAuth => "a browser",
            },
            if at == 0 && accounts.len() > 1 {
                "; used for private datasets"
            } else {
                ""
            }
        );
    }
    for (saved, result) in checked {
        let owner = saved
            .handle
            .as_ref()
            .map_or(saved.owner.to_string(), |h| h.to_string());
        text += &format!("{}, the instance of {owner}\n", saved.url);
        match result {
            Some(Ok(who)) => text += &format!("  token {}\n", describe_token(&who)),
            Some(Err(error)) => text += &format!("  {}\n", line(&error.to_string())),
            None => {}
        }
    }
    print(text)
}

//! `share`, `unshare` and `members`.

use anyhow::Result;
use chrono::{Duration, Local};
use igloo_core::{
    Client, Name,
    publish::{InstanceClient, Member, MemberLimits, MembersRequest},
};
use serde_json::json;

use crate::cli::{InstanceArgs, Members, Share};
use crate::context::{Context, check_owner, no_version};
use crate::output::{count, print, print_json};

async fn instance(ctx: &Context, name: &Name, args: &InstanceArgs) -> Result<InstanceClient> {
    no_version(name)?;
    let client: Client = ctx.client().await?;
    let instance = ctx.instance(&client, &name.authority, args).await?;
    check_owner(&client, name, &instance.whoami().await?).await?;
    Ok(instance)
}

pub async fn list(ctx: &Context, args: Members) -> Result<()> {
    let instance = instance(ctx, &args.name, &args.instance).await?;
    let members = instance.members(&args.name.dataset).await?;
    if ctx.json {
        return print_json(&json!({ "members": members }));
    }
    print(describe(&args.name, &members))
}

fn describe(name: &Name, members: &[Member]) -> String {
    if members.is_empty() {
        return format!("Only you can read {name}.");
    }
    let mut text = format!(
        "{} can read {name}, besides you:\n",
        if members.len() == 1 {
            "1 person".into()
        } else {
            format!("{} people", members.len())
        }
    );
    for member in members {
        text += &match &member.handle {
            Some(handle) => format!("  {handle} ({})\n", member.did),
            None => format!("  {}\n", member.did),
        };
    }
    text
}

pub async fn share(ctx: &Context, args: Share) -> Result<()> {
    change(ctx, args, true).await
}

pub async fn unshare(ctx: &Context, args: Share) -> Result<()> {
    change(ctx, args, false).await
}

async fn change(ctx: &Context, args: Share, add: bool) -> Result<()> {
    let instance = instance(ctx, &args.name, &args.instance).await?;
    let people: Vec<_> = args.people.iter().map(ToString::to_string).collect();
    let mut request = MembersRequest {
        dataset: args.name.dataset.clone(),
        add: Vec::new(),
        remove: Vec::new(),
    };
    *(if add {
        &mut request.add
    } else {
        &mut request.remove
    }) = people.clone();
    let update = instance.update_members(&request).await?;
    let now = Local::now();
    let at = |seconds| now + Duration::seconds(i64::try_from(seconds).unwrap_or(i64::MAX / 1000));
    if ctx.json {
        let mut value = json!({ "members": update.members, "limits": update.limits });
        if !add {
            value["linksEndBy"] = at(update.limits.link_seconds).to_rfc3339().into();
            value["recordsEndBy"] = at(update.limits.record_seconds).to_rfc3339().into();
        }
        return print_json(&value);
    }
    let who = people.join(", ");
    let name = &args.name;
    if add {
        print(format!(
            "Shared with {who}. They sign in with `igloo login <handle>`, then use \
             `igloo get {name}`.\n{}",
            describe(name, &update.members)
        ))
    } else {
        let clock = |seconds| at(seconds).format("%H:%M:%S").to_string();
        let MemberLimits {
            link_seconds,
            record_seconds,
        } = update.limits;
        print(format!(
            "Removed {who}. They get no new links from now on.\n\
             Links they already have work until {} at the latest ({}).\n\
             They may still see the description until {} ({}).\n\
             What they have downloaded stays with them.\n{}",
            clock(link_seconds),
            time(link_seconds),
            clock(record_seconds),
            time(record_seconds),
            describe(name, &update.members)
        ))
    }
}

/// `5 minutes`.
fn time(seconds: u64) -> String {
    match seconds {
        s if s >= 7200 && s.is_multiple_of(3600) => count(s / 3600, "hour"),
        s if s >= 60 && s.is_multiple_of(60) => count(s / 60, "minute"),
        s => count(s, "second"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times() {
        let texts = [300, 60, 90, 3600, 7200].map(time);
        assert_eq!(
            texts,
            [
                "5 minutes",
                "1 minute",
                "90 seconds",
                "60 minutes",
                "2 hours"
            ]
        );
    }
}

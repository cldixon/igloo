//! One module per command, or per few that belong together.

use igloo_core::{Dataset, LocationProblem};

use crate::output::{line, note};

pub mod account;
pub mod cache;
pub mod cat;
pub mod edit;
pub mod get;
pub mod info;
pub mod mcp;
pub mod members;
pub mod mirror;
pub mod publish;
pub mod search;
pub mod verify;

/// A few locations may have failed even though everything worked in the end. Worth a warning: the
/// owner should know, above all when one serves wrong bytes.
fn warn_about_locations(dataset: &Dataset) {
    const MOST: usize = 5;
    let problems = dataset.problems();
    for problem in problems.iter().take(MOST) {
        note(format!("Warning: {}", describe(problem)));
    }
    if problems.len() > MOST {
        note(format!("Warning: {} more like that", problems.len() - MOST));
    }
}

fn describe(problem: &LocationProblem) -> String {
    line(&problem.to_string())
}

/// The name people know a dataset by, without a version.
fn plain_name(dataset: &Dataset) -> String {
    match dataset.handle() {
        Some(handle) => format!("{handle}/{}", dataset.slug()),
        None => format!("{}/{}", dataset.owner(), dataset.slug()),
    }
}

//! The command line's shape. Doc comments are its help.

use std::path::PathBuf;

use clap::{Args, Parser, Subcommand};
use igloo_core::{Name, name::Authority};

const NAMES: &str = "\
Datasets are named <handle>/<dataset>, such as cldixon.com/usbr. Add @3 for version 3, or
@sha256:<hash> for exactly one manifest. Without either you get the latest version.

Every file is checked against the hashes its owner published, wherever it comes from.";

/// Find, download, verify, publish and share datasets.
#[derive(Debug, Parser)]
#[command(name = "igloo", version, after_help = NAMES, propagate_version = true)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,

    #[command(flatten)]
    pub global: Global,
}

#[derive(Debug, Args)]
pub struct Global {
    /// Print JSON instead of text
    #[arg(long, global = true)]
    pub json: bool,

    /// Read private datasets as this signed-in account, instead of the last one that signed in
    #[arg(long, global = true, value_name = "HANDLE", env = "IGLOO_ACCOUNT")]
    pub account: Option<Authority>,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Download a dataset, or some of its files
    Get(Get),
    /// Describe a dataset: licence, versions, files, columns and locations
    Info(NameOnly),
    /// List a dataset's files
    Ls(NameOnly),
    /// List a dataset's versions
    Log(Log),
    /// Check a downloaded copy, or every location, against the published hashes
    Verify(Verify),
    /// Print the first rows of a file
    Cat(Cat),
    /// Search published datasets, and private ones you can read
    Search(Search),
    /// Publish files as a new version of a dataset
    Publish(Box<Publish>),
    /// Change a dataset's title, description, licence, tags or readme, without a new version
    Edit(Box<Edit>),
    /// Show or change where a dataset's record says its files are
    Locations(Box<Locations>),
    /// Let people read a private dataset
    Share(Share),
    /// Stop people from reading a private dataset
    Unshare(Share),
    /// List who can read a private dataset
    Members(Members),
    /// Copy a dataset to another bucket, to serve it from there too
    Mirror(Mirror),
    /// Sign in to read private datasets, or save an instance's publishing token
    Login(Login),
    /// Forget a sign-in or a publishing token
    Logout(Logout),
    /// Show who is signed in
    Whoami(WhoAmI),
    /// Show or clear what is kept on this computer
    Cache(Cache),
    /// Browse datasets in the terminal
    #[cfg(feature = "tui")]
    Tui(Tui),
    /// Serve datasets to AI tools over the Model Context Protocol, on stdin and stdout
    Mcp,
}

#[derive(Debug, Args)]
pub struct NameOnly {
    /// The dataset, such as cldixon.com/usbr or cldixon.com/usbr@3
    pub name: Name,
}

#[derive(Debug, Args)]
pub struct Get {
    /// The dataset, such as cldixon.com/usbr or cldixon.com/usbr@3
    pub name: Name,
    /// Where to put the files [default: a directory named after the dataset]
    #[arg(short, long, value_name = "DIR")]
    pub output: Option<PathBuf>,
    /// Only these files, by their path in the dataset
    #[arg(short, long = "file", value_name = "PATH", num_args = 1..)]
    pub files: Vec<String>,
    /// Replace files that were changed since they were downloaded
    #[arg(long)]
    pub force: bool,
}

#[derive(Debug, Args)]
pub struct Log {
    /// The dataset, such as cldixon.com/usbr
    pub name: Name,
    /// Show at most this many versions
    #[arg(short = 'n', long, value_name = "N", default_value_t = 20)]
    pub limit: usize,
}

#[derive(Debug, Args)]
#[command(after_help = "\
A directory that `igloo get` made is checked offline, against the manifest it left there. Give a
name instead to check against what is published.")]
pub struct Verify {
    /// A directory made by `igloo get`, or a dataset's name
    #[arg(value_name = "NAME|DIR")]
    pub target: String,
    /// With a name: where the copy is [default: a directory named after the dataset]
    #[arg(short, long, value_name = "DIR", conflicts_with = "remote")]
    pub dir: Option<PathBuf>,
    /// Do not mind files that were not downloaded
    #[arg(long, conflicts_with = "remote")]
    pub partial: bool,
    /// Download everything from every location and check that. Keeps nothing
    #[arg(long)]
    pub remote: bool,
}

#[derive(Debug, Args)]
#[command(after_help = "\
Tables (parquet, csv, tsv, jsonl, arrow) are printed as rows; with --json, one JSON object per
line. Any other file is printed as it is.")]
pub struct Cat {
    /// The dataset, such as cldixon.com/usbr
    pub name: Name,
    /// The file's path in the dataset
    pub path: String,
    /// How many rows
    #[arg(short = 'n', long, value_name = "N", default_value_t = 20)]
    pub head: usize,
    /// Every row
    #[arg(long, conflicts_with = "head")]
    pub all: bool,
    /// Only these columns
    #[arg(short, long, value_name = "NAME", value_delimiter = ',')]
    pub columns: Vec<String>,
    /// Print a table's file as it is, too
    #[arg(long, conflicts_with_all = ["head", "all", "columns"])]
    pub raw: bool,
}

#[derive(Debug, Args)]
#[command(after_help = "\
Private datasets come from a list kept on this computer and, with a token that may read, from your
own instance. They are only ever listed to you. Your search words do go to the main site, unless
you use --private.")]
pub struct Search {
    /// Words to look for in names, titles, descriptions, tags and columns
    pub query: Vec<String>,
    /// Has a column with this in its name
    #[arg(long, value_name = "NAME")]
    pub column: Option<String>,
    /// Has a column of this DuckDB type, such as DOUBLE
    #[arg(long = "type", value_name = "TYPE")]
    pub column_type: Option<String>,
    /// Has files of this format, such as parquet
    #[arg(long)]
    pub format: Option<String>,
    /// Has this tag
    #[arg(long)]
    pub tag: Option<String>,
    /// By this handle or DID
    #[arg(long, value_name = "HANDLE")]
    pub owner: Option<String>,
    /// Only published datasets
    #[arg(long, conflicts_with = "private")]
    pub public: bool,
    /// Only private datasets, without asking the main site
    #[arg(long)]
    pub private: bool,
    /// How many published datasets, up to 100
    #[arg(short = 'n', long, value_name = "N", default_value_t = 20, value_parser = clap::value_parser!(u32).range(1..=100))]
    pub limit: u32,
    /// Continue from an earlier search
    #[arg(long)]
    pub cursor: Option<String>,
}

/// Which instance to talk to, and with what.
#[derive(Debug, Args)]
pub struct InstanceArgs {
    /// The instance's address [default: the one you logged in to]
    #[arg(long, value_name = "URL", env = "IGLOO_INSTANCE")]
    pub instance: Option<String>,
    /// A publishing token, instead of the saved one. Only sent to --instance, or to the instance
    /// you logged in to
    #[arg(
        long,
        value_name = "TOKEN",
        env = "IGLOO_TOKEN",
        hide_env_values = true
    )]
    pub token: Option<String>,
}

impl InstanceArgs {
    /// For commands that seldom need an instance, and so have no options for it.
    pub fn from_env() -> Self {
        let var = |name| std::env::var(name).ok();
        Self {
            instance: var("IGLOO_INSTANCE"),
            token: var("IGLOO_TOKEN"),
        }
    }
}

/// What to say about a dataset.
#[derive(Debug, Args)]
pub struct MetaArgs {
    /// A short title. Fields you leave out stay as they are
    #[arg(long)]
    pub title: Option<String>,
    /// What the data is
    #[arg(long)]
    pub description: Option<String>,
    /// An SPDX id such as CC-BY-4.0, or free text
    #[arg(long, visible_alias = "licence")]
    pub license: Option<String>,
    /// A tag. Repeat for more. Replaces the tags the dataset has
    #[arg(long = "tag", value_name = "TAG")]
    pub tags: Vec<String>,
    /// A Markdown file to show as the dataset's readme
    #[arg(long, value_name = "FILE")]
    pub readme: Option<PathBuf>,
}

#[derive(Debug, Args)]
pub struct BucketArgs {
    /// The bucket's S3 endpoint, for stores other than AWS
    #[arg(long, value_name = "URL")]
    pub endpoint: Option<String>,
    /// The bucket's region
    #[arg(long)]
    pub region: Option<String>,
}

#[derive(Debug, Args)]
#[command(after_help = "\
Two ways to publish:

  igloo publish ./data --as cldixon.com/usbr
      Uploads what is new through your instance. Files an earlier version has are not sent again.

  igloo publish s3://bucket/exports --as cldixon.com/usbr
      For files that are already in your instance's bucket. They stay where they are; igloo reads
      them to hash them, with your own S3 credentials (AWS_* variables or profile).

A .iglooignore file lists what to leave out, in the syntax of .gitignore. Hidden files are left out
anyway. A version can never be changed after it is published.")]
pub struct Publish {
    /// A directory, files, or s3://bucket/prefix
    #[arg(required = true, value_name = "PATH")]
    pub paths: Vec<String>,
    /// The dataset to publish to: <handle>/<name>
    #[arg(long = "as", value_name = "NAME")]
    pub name: Name,
    /// Make a new dataset private: only people you share it with can read it
    #[arg(long)]
    pub private: bool,
    /// What changed in this version
    #[arg(short = 'm', long)]
    pub note: Option<String>,
    #[command(flatten)]
    pub meta: MetaArgs,
    /// Show what would be published, and change nothing
    #[arg(short = 'n', long)]
    pub dry_run: bool,
    /// Publish even if no file changed
    #[arg(long)]
    pub force: bool,
    /// Include hidden files
    #[arg(long)]
    pub hidden: bool,
    #[command(flatten)]
    pub instance: InstanceArgs,
    #[command(flatten)]
    pub bucket: BucketArgs,
    /// With s3://: the instance's folder in the bucket, if it uses one [default: found by itself]
    #[arg(long, value_name = "PREFIX")]
    pub root: Option<String>,
    /// With s3://: read every file again, even those not written to since the last version
    #[arg(long)]
    pub rehash: bool,
}

#[derive(Debug, Args)]
#[command(after_help = "\
Give an empty value to remove something, such as --description '' or --tag ''. Files and versions
stay as they are.")]
#[command(group = clap::ArgGroup::new("change")
    .args(["title", "description", "license", "tags", "readme"])
    .required(true)
    .multiple(true))]
pub struct Edit {
    /// The dataset, such as cldixon.com/usbr
    pub name: Name,
    #[command(flatten)]
    pub meta: MetaArgs,
    #[command(flatten)]
    pub instance: InstanceArgs,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
pub enum LocationType {
    /// A public address that files are read from directly
    Https,
    /// An igloo instance, which gives out links
    Gate,
}

#[derive(Debug, Args)]
#[command(after_help = "\
Without --add or --remove, lists the locations in the order they are tried. Files are always checked
against their hashes, so a location can only fail, never serve something wrong. The instance's own
location cannot be removed.")]
pub struct Locations {
    /// The dataset, such as cldixon.com/usbr
    pub name: Name,
    /// Add this location. Repeat for more
    #[arg(long, value_name = "URL")]
    pub add: Vec<String>,
    /// What kind of location --add is
    #[arg(
        long = "type",
        value_name = "TYPE",
        default_value = "https",
        requires = "add"
    )]
    pub location_type: LocationType,
    /// Remove the location with this address. Repeat for more
    #[arg(long, value_name = "URL")]
    pub remove: Vec<String>,
    #[command(flatten)]
    pub instance: InstanceArgs,
}

#[derive(Debug, Args)]
pub struct Share {
    /// The dataset, such as cldixon.com/drafts
    pub name: Name,
    /// Whose access to change: handles or DIDs
    #[arg(required = true, value_name = "HANDLE")]
    pub people: Vec<Authority>,
    #[command(flatten)]
    pub instance: InstanceArgs,
}

#[derive(Debug, Args)]
pub struct Members {
    /// The dataset, such as cldixon.com/drafts
    pub name: Name,
    #[command(flatten)]
    pub instance: InstanceArgs,
}

#[derive(Debug, Args)]
#[command(after_help = "\
Uses your own S3 credentials (AWS_* variables or profile). Files are checked on the way, and kept
under the same keys, so the copy can be added to the dataset as another location.")]
pub struct Mirror {
    /// The dataset, such as cldixon.com/usbr
    pub name: Name,
    /// Where to copy it
    #[arg(long, value_name = "s3://BUCKET/PREFIX")]
    pub to: igloo_core::bucket::BucketUrl,
    #[command(flatten)]
    pub bucket: BucketArgs,
    /// The address that --to can be read at by everyone, to print the finished location
    #[arg(long, value_name = "URL")]
    pub public_url: Option<String>,
    /// Also add --public-url to the dataset's locations, after checking that the copy can be read
    /// there
    #[arg(long, requires = "public_url")]
    pub add_location: bool,
    #[command(flatten)]
    pub instance: InstanceArgs,
}

#[derive(Debug, Args)]
#[command(after_help = "\
  igloo login maya.example.com
      Sign in with your browser, to read private datasets that were shared with you.

  igloo login maya.example.com --password-stdin < password.txt
      The same on a computer without a browser. Needs the account's own password: app passwords
      cannot read private data.

  igloo login --instance https://data.example.com --token-stdin < token.txt
      Save a publishing token made in your instance's console.")]
pub struct Login {
    /// The handle to sign in with
    #[arg(required_unless_present = "instance")]
    pub handle: Option<igloo_core::Handle>,
    /// Read the account's password from standard input instead of opening a browser
    #[arg(long, requires = "handle")]
    pub password_stdin: bool,
    /// Print the sign-in page's address instead of opening it
    #[arg(long, conflicts_with = "password_stdin")]
    pub no_browser: bool,
    /// Save a publishing token for this instance
    #[arg(long, value_name = "URL", conflicts_with_all = ["handle", "password_stdin", "no_browser"])]
    pub instance: Option<String>,
    /// The publishing token. Prefer --token-stdin: other programs can see arguments
    #[arg(
        long,
        value_name = "TOKEN",
        env = "IGLOO_TOKEN",
        hide_env_values = true
    )]
    pub token: Option<String>,
    /// Read the publishing token from standard input
    #[arg(long, requires = "instance")]
    pub token_stdin: bool,
}

#[derive(Debug, Args)]
pub struct Logout {
    /// The account to forget [default: the only one]
    pub account: Option<Authority>,
    /// Forget this instance's publishing token
    #[arg(long, value_name = "URL", conflicts_with = "account")]
    pub instance: Option<String>,
    /// Forget everything
    #[arg(long, conflicts_with_all = ["account", "instance"])]
    pub all: bool,
}

#[derive(Debug, Args)]
pub struct WhoAmI {
    /// Ask each instance what its token may do
    #[arg(long)]
    pub check: bool,
}

#[derive(Debug, Args)]
pub struct Cache {
    #[command(subcommand)]
    pub action: Option<CacheAction>,
}

#[derive(Debug, Subcommand)]
pub enum CacheAction {
    /// Show where the cache is and how large
    Ls,
    /// Delete it. Downloads you made with `igloo get` are not in it
    Clear {
        /// Only what belongs to private datasets
        #[arg(long)]
        private: bool,
    },
}

#[cfg(feature = "tui")]
#[derive(Debug, Args)]
pub struct Tui {
    /// Start with this search
    pub query: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn is_consistent() {
        Cli::command().debug_assert();
    }

    #[test]
    fn names_are_checked_while_parsing() {
        let parse = |line: &str| Cli::try_parse_from(line.split(' '));
        assert!(
            parse("igloo info lab.edu/water@3 --json")
                .unwrap()
                .global
                .json
        );
        let pinned = format!("igloo ls did:web:a.com/b@sha256:{}", "ab".repeat(32));
        assert!(parse(&pinned).is_ok());
        assert!(parse("igloo info water").is_err());
        assert!(parse("igloo publish x --as lab.edu/Water").is_err());
        assert!(parse("igloo login").is_err());
        assert!(parse("igloo login --instance https://a.com").is_ok());
        assert!(parse("igloo search --public --private x").is_err());
        assert!(parse("igloo edit lab.edu/water").is_err());
        assert!(parse("igloo edit lab.edu/water --tag a --tag b").is_ok());
        assert!(parse("igloo locations lab.edu/water").is_ok());
        assert!(parse("igloo locations lab.edu/water --type gate").is_err());
        assert!(parse("igloo mirror lab.edu/water --to s3://b --add-location").is_err());
    }
}

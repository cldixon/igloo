//! The command line's shape. Doc comments are its help.

use std::path::PathBuf;

use clap::{ArgGroup, Args, Parser, Subcommand};
use igloo_core::{
    Address, Place,
    api::{Access, Provider, Scope},
};

const NAMES: &str = "\
Datasets are named data.example.com/flows, or just flows in the instance you signed in to last.
Files are named flows/2026/may.csv. Links copied from the browser work too.

Run igloo alone to browse in the terminal.";

/// Work with the datasets of an Igloo instance
#[derive(Debug, Parser)]
#[command(name = "igloo", version, after_help = NAMES, max_term_width = 100)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,

    #[command(flatten)]
    pub global: Global,
}

#[derive(Debug, Args)]
pub struct Global {
    /// Print JSON instead of text
    #[arg(long, global = true)]
    pub json: bool,

    /// The instance to use for names without an address [default: the last one signed in to]
    #[arg(long, global = true, value_name = "ADDRESS", env = "IGLOO_INSTANCE")]
    pub instance: Option<Address>,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Sign in to an instance
    Login(Login),
    /// Forget the sign-in for an instance
    Logout(Logout),
    /// Show which instances you are signed in to, and what you may do there
    Whoami,
    /// List datasets, or the files of one
    Ls(Ls),
    /// Describe a dataset: its files, columns and README
    Info(Name),
    /// Print the first rows of a file
    Head(Head),
    /// Run SQL over datasets, on this computer
    Query(Query),
    /// Download a dataset, or some of its files
    Get(Get),
    /// Upload files into a dataset
    Put(Put),
    /// Make, list and revoke share links
    Share(Share),
    /// Make a dataset of a folder in a bucket
    Add(Box<Add>),
    /// Change a dataset's name, description or visibility
    Edit(Box<Edit>),
    /// Forget a dataset. Its files stay in the bucket
    Forget(Forget),
    /// Connect buckets and look into them
    #[command(subcommand)]
    Bucket(Bucket),
    /// Serve datasets to AI tools over MCP, on stdin and stdout
    Mcp(Mcp),
    /// Open a dataset's page in the browser
    Open(Name),
}

#[derive(Debug, Args)]
pub struct Login {
    /// The instance, such as data.example.com
    pub address: Address,
    /// What to ask for. You can allow less in the browser
    #[arg(long, value_name = "SCOPE", default_value = "admin")]
    pub scope: Scope,
    /// Save a token you have instead of asking in the browser. It is asked for, or read from
    /// standard input
    #[arg(long)]
    pub token: bool,
    /// Only print the address to open
    #[arg(long)]
    pub no_browser: bool,
}

#[derive(Debug, Args)]
pub struct Logout {
    /// The instance [default: the one used by default]
    pub address: Option<Address>,
}

#[derive(Debug, Args)]
pub struct Ls {
    /// A dataset, a folder in one such as flows/2026/, or an instance
    pub name: Option<String>,
    /// A folder in the dataset
    pub folder: Option<String>,
    /// List the files in all folders
    #[arg(short, long)]
    pub recursive: bool,
}

#[derive(Debug, Args)]
pub struct Name {
    /// The dataset, such as flows or data.example.com/flows
    pub name: Place,
}

#[derive(Debug, Args)]
pub struct Head {
    /// The file, such as flows/2026/may.csv
    pub file: Place,
    /// How many rows, up to 200
    #[arg(short = 'n', long, value_name = "N", default_value_t = 20,
          value_parser = clap::value_parser!(u16).range(1..=200))]
    pub rows: u16,
}

#[derive(Debug, Args)]
#[command(after_help = "\
Tables:
  flows                          all files of a dataset together, if they have the same columns
  \"flows/2026/may.parquet\"       one file, in double quotes
  \"data.example.com/flows\"       a dataset of another instance

Column names are case-sensitive. Only the bytes a query needs are downloaded.")]
pub struct Query {
    /// One SELECT statement, or - to read it from standard input
    pub sql: String,
    /// Stop after this many rows [default: 100 as a table, else all]
    #[arg(short = 'n', long, value_name = "N")]
    pub rows: Option<usize>,
    /// Print CSV instead of a table
    #[arg(long, conflicts_with = "json")]
    pub csv: bool,
}

#[derive(Debug, Args)]
#[command(after_help = "\
Files that are there already are skipped, and broken off downloads go on where they were. A file
that differs from the one in the bucket is replaced.")]
pub struct Get {
    /// The dataset, or a file or folder in it
    pub name: Place,
    /// Where to put the files [default: a directory named after the dataset]
    #[arg(short, long, value_name = "DIR")]
    pub output: Option<PathBuf>,
    /// Only these files: paths, folders ending in /, or patterns such as '2026/*.csv'
    #[arg(short, long = "file", value_name = "PATH", num_args = 1..)]
    pub files: Vec<String>,
}

#[derive(Debug, Args)]
pub struct Put {
    /// The dataset, or a folder in it. Its bucket must allow uploads
    pub name: Place,
    /// Files, or folders to upload with everything in them except hidden files
    #[arg(required = true, value_name = "FILE")]
    pub files: Vec<PathBuf>,
    /// Put them in this folder of the dataset
    #[arg(long, value_name = "FOLDER")]
    pub to: Option<String>,
    /// Replace files that exist
    #[arg(long)]
    pub overwrite: bool,
}

#[derive(Debug, Args)]
#[command(after_help = "\
Anyone with the link can read the dataset until it expires. The link is shown only once.")]
pub struct Share {
    /// The dataset
    #[arg(required_unless_present = "revoke")]
    pub name: Option<Place>,
    /// Share only this file of it
    #[arg(conflicts_with_all = ["list", "revoke"])]
    pub file: Option<String>,
    /// How long the link works, up to 365
    #[arg(long, value_name = "N", default_value_t = 7,
          value_parser = clap::value_parser!(u32).range(1..=365))]
    pub days: u32,
    /// A name for the link, for yourself
    #[arg(long = "name", value_name = "NAME", id = "label")]
    pub label: Option<String>,
    /// List the dataset's share links
    #[arg(long, conflicts_with = "revoke")]
    pub list: bool,
    /// Stop a link from working
    #[arg(long, value_name = "ID")]
    pub revoke: Option<String>,
}

#[derive(Debug, Args)]
pub struct Meta {
    /// A title for people. For this and the next ones, "" clears it
    #[arg(long)]
    pub title: Option<String>,
    #[arg(long, value_name = "TEXT")]
    pub description: Option<String>,
    /// Such as CC-BY-4.0
    #[arg(long)]
    pub license: Option<String>,
    /// Tags, separated by commas
    #[arg(long, value_name = "TAGS")]
    pub tags: Option<String>,
    /// A Markdown file, or - for standard input. Without one, README.md in the folder is shown
    #[arg(long, value_name = "FILE")]
    pub readme: Option<PathBuf>,
}

#[derive(Debug, Args)]
#[command(group(ArgGroup::new("what").required(true).args(["folder", "file"])))]
pub struct Add {
    /// What to call it
    pub name: Place,
    /// The bucket, by its name in Igloo [default: the only one]
    #[arg(long)]
    pub bucket: Option<String>,
    /// The folder to use, such as flows/. Use / for the whole bucket
    #[arg(long)]
    pub folder: Option<String>,
    /// Use only this file of the bucket
    #[arg(long, value_name = "KEY")]
    pub file: Option<String>,
    /// Let anyone read it. Otherwise it is private
    #[arg(long)]
    pub public: bool,
    #[command(flatten)]
    pub meta: Meta,
}

#[derive(Debug, Args)]
#[command(group(ArgGroup::new("change").required(true).multiple(true)
    .args(["rename", "public", "private", "title", "description", "license", "tags", "readme"])))]
pub struct Edit {
    /// The dataset
    pub name: Place,
    /// Give it another name. Its old address stops working
    #[arg(long, value_name = "NAME")]
    pub rename: Option<String>,
    /// Let anyone read it
    #[arg(long, conflicts_with = "private")]
    pub public: bool,
    /// Let only you, your tokens and share links read it
    #[arg(long)]
    pub private: bool,
    #[command(flatten)]
    pub meta: Meta,
}

#[derive(Debug, Args)]
pub struct Forget {
    /// The dataset
    pub name: Place,
    /// Do not ask
    #[arg(short, long)]
    pub yes: bool,
}

#[derive(Debug, Subcommand)]
pub enum Bucket {
    /// List connected buckets
    Ls,
    /// Connect a bucket. Asks for what is not given
    Add(Box<BucketAdd>),
    /// List the folders and files of a bucket
    Browse {
        /// The bucket, by its name in Igloo
        bucket: String,
        /// A folder in it
        #[arg(default_value = "")]
        folder: String,
    },
    /// Check that a bucket can still be read
    Check {
        /// The bucket, by its name in Igloo
        bucket: String,
    },
    /// Disconnect a bucket. Its files stay
    Forget {
        /// The bucket, by its name in Igloo
        bucket: String,
        /// Forget the datasets in it too
        #[arg(long)]
        datasets: bool,
        /// Do not ask
        #[arg(short, long)]
        yes: bool,
    },
}

#[derive(Debug, Args)]
#[command(after_help = "\
The secret access key is asked for, or read from IGLOO_S3_SECRET_ACCESS_KEY or standard input. It is
never an argument, because those end up in your shell's history.")]
pub struct BucketAdd {
    /// r2, s3, railway, b2, tigris, spaces, gcs, minio or other
    #[arg(long)]
    pub provider: Option<Provider>,
    /// The service's address, where the provider has several
    #[arg(long, value_name = "URL", env = "IGLOO_S3_ENDPOINT")]
    pub endpoint: Option<String>,
    #[arg(long, env = "IGLOO_S3_REGION")]
    pub region: Option<String>,
    /// The bucket's name at the provider
    #[arg(long, env = "IGLOO_S3_BUCKET")]
    pub bucket: Option<String>,
    /// Let Igloo see only this folder of the bucket
    #[arg(long, value_name = "FOLDER", env = "IGLOO_S3_PREFIX")]
    pub prefix: Option<String>,
    /// The ID of the key, which is not a secret
    #[arg(
        long,
        value_name = "ID",
        env = "IGLOO_S3_ACCESS_KEY_ID",
        hide_env_values = true
    )]
    pub access_key_id: Option<String>,
    /// Read the secret access key from standard input
    #[arg(long)]
    pub secret_stdin: bool,
    /// What to call it in Igloo [default: the bucket's name]
    #[arg(long)]
    pub name: Option<String>,
    /// Use write to let Igloo add files. It never deletes any
    #[arg(
        long,
        value_name = "ACCESS",
        default_value = "read",
        env = "IGLOO_S3_ACCESS"
    )]
    pub access: Access,
}

#[derive(Debug, Args)]
#[command(after_help = "\
To use it, give your AI tool the command `igloo mcp`. For Claude Code:
  claude mcp add igloo -- igloo mcp")]
pub struct Mcp {
    /// Also offer tools that make share links and change descriptions
    #[arg(long)]
    pub allow_write: bool,
    /// Where the download tool saves files, and the only place it can
    #[arg(long, value_name = "DIR", env = "IGLOO_DOWNLOAD_DIR")]
    pub download_dir: Option<PathBuf>,
}

#[test]
fn arguments_are_consistent() {
    use clap::CommandFactory;
    Cli::command().debug_assert();
}

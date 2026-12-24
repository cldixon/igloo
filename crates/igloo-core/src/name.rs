//! Addresses of instances, names of datasets, and paths in them.

use std::{
    fmt,
    net::IpAddr,
    path::{Path, PathBuf},
    str::FromStr,
};

use url::{Host, Url};

use crate::error::{Error, Result};

/// Names Igloo uses itself.
const RESERVED: [&str; 14] = [
    "admin", "api", "mcp", "s", "login", "setup", "connect", "healthz", "assets", "static",
    "robots", "favicon", "docs", "about",
];

/// Where an instance is: `data.example.com`, or `http://localhost:8080`.
///
/// Always https, except on this computer and in private networks.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Address(Url);

impl Address {
    /// Its origin, such as `https://data.example.com`.
    pub fn origin(&self) -> String {
        self.0.origin().ascii_serialization()
    }

    /// Whether it is on this computer or in a private network.
    pub(crate) fn is_local(&self) -> bool {
        is_local(&self.0)
    }

    pub fn host(&self) -> String {
        host(&self.0)
    }

    /// An address below this one. Each part is encoded; `query` may be empty.
    pub(crate) fn join<'a>(
        &self,
        parts: impl IntoIterator<Item = &'a str>,
        query: &[(&str, &str)],
    ) -> Url {
        let mut url = self.0.clone();
        url.path_segments_mut()
            .expect("an http URL has a path")
            .clear()
            .extend(parts);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        url
    }
}

/// The host and port of a URL: all that is safe to show of a signed one.
pub(crate) fn host(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.into(),
    }
}

/// This computer, or an address that only exists in someone's own network.
pub(crate) fn is_local(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(name)) => name == "localhost" || name.ends_with(".localhost"),
        Some(Host::Ipv4(ip)) => is_local_ip(ip.into()),
        Some(Host::Ipv6(ip)) => is_local_ip(ip.to_ipv4_mapped().map_or(ip.into(), IpAddr::V4)),
        None => false,
    }
}

fn is_local_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
    }
}

impl FromStr for Address {
    type Err = Error;

    fn from_str(text: &str) -> Result<Self> {
        let text = text.trim();
        let wrong = |why: &str| {
            // What was pasted may be a link with a secret in it.
            let shown = text.split(['?', '#']).next().unwrap_or_default();
            Error::InvalidName(format!("{shown:?} is not an address of an instance: {why}"))
        };
        let example = "expected something like data.example.com";
        let url = if text.contains("://") {
            Url::parse(text).map_err(|_| wrong(example))?
        } else {
            let url = Url::parse(&format!("https://{text}")).map_err(|_| wrong(example))?;
            if is_local(&url) {
                // Parsed again, because the port was read as one for https.
                Url::parse(&format!("http://{text}")).map_err(|_| wrong(example))?
            } else {
                url
            }
        };
        if !url.username().is_empty() || url.password().is_some() {
            return Err(wrong("leave out the user name and password"));
        }
        match url.scheme() {
            "https" => {}
            "http" if is_local(&url) => {}
            "http" => {
                return Err(wrong(
                    "http is only for localhost and private networks; use https",
                ));
            }
            _ => return Err(wrong("it must start with https://")),
        }
        if url.host_str().is_none_or(str::is_empty) {
            return Err(wrong(example));
        }
        let origin = url.origin().ascii_serialization();
        Ok(Self(Url::parse(&origin).map_err(|_| wrong(example))?))
    }
}

/// Short when that says the same: `data.example.com`.
impl fmt::Display for Address {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let usual = if self.is_local() { "http" } else { "https" };
        if self.0.scheme() == usual {
            f.write_str(&self.host())
        } else {
            f.write_str(&self.origin())
        }
    }
}

/// What a name points to in an instance.
#[derive(Clone, PartialEq, Eq, Hash)]
pub enum Kind {
    /// A dataset, by its slug.
    Dataset(String),
    /// A share link. The secret is all it takes to read it.
    Share(String),
}

impl fmt::Debug for Kind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Dataset(slug) => write!(f, "Dataset({slug:?})"),
            Self::Share(_) => f.write_str("Share(…)"),
        }
    }
}

/// `data.example.com/flows/2026/may.csv`: a dataset, and maybe a file or folder in it. Without the
/// address, it is in the instance that is used by default.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    pub instance: Option<Address>,
    pub kind: Kind,
    /// Empty for all of the dataset. A folder may end in "/".
    pub path: String,
}

impl Place {
    /// The slug, unless it is a share link.
    pub fn slug(&self) -> Result<&str> {
        match &self.kind {
            Kind::Dataset(slug) => Ok(slug),
            Kind::Share(_) => Err(Error::InvalidName(
                "this needs a dataset's name, not a share link".into(),
            )),
        }
    }

    /// For what works on whole datasets.
    pub fn without_path(self) -> Result<Self> {
        if self.path.is_empty() {
            return Ok(self);
        }
        Err(Error::InvalidName(format!(
            "expected only a dataset, without {:?}",
            self.path
        )))
    }
}

impl FromStr for Place {
    type Err = Error;

    fn from_str(text: &str) -> Result<Self> {
        let text = text.trim();
        let (scheme, rest) = match text.split_once("://") {
            Some((scheme, rest)) => (Some(scheme), rest),
            None => (None, text),
        };
        let (first, after) = rest.split_once('/').unwrap_or((rest, ""));
        // A slug has neither dots nor colons, and almost every address does.
        let has_address = scheme.is_some() || first.contains(['.', ':']) || first == "localhost";
        let (instance, rest) = if has_address {
            let address = match scheme {
                Some(scheme) => format!("{scheme}://{first}"),
                None => first.into(),
            };
            (Some(address.parse::<Address>()?), after)
        } else {
            (None, rest)
        };
        // What starts with https:// was likely copied from a browser, where paths are encoded.
        let decode = |part: &str| match scheme {
            Some(_) => percent_decode(part),
            None => part.into(),
        };
        let rest = if scheme.is_some() {
            rest.split(['?', '#']).next().unwrap_or_default()
        } else {
            rest
        };
        let (name, mut path) = rest.split_once('/').unwrap_or((rest, ""));
        let kind = if name == "s" && has_address && !path.is_empty() {
            let (secret, after) = path.split_once('/').unwrap_or((path, ""));
            path = after;
            Kind::Share(secret.into())
        } else if name.is_empty() && has_address {
            return Err(Error::InvalidName(format!(
                "{first} is an instance; name one of its datasets, as in {first}/flows"
            )));
        } else {
            check_slug(name)?;
            Kind::Dataset(name.into())
        };
        let path = decode(path);
        if !path.is_empty() {
            check_path(path.strip_suffix('/').unwrap_or(&path))?;
        }
        Ok(Self {
            instance,
            kind,
            path,
        })
    }
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let hex = bytes.get(at + 1..at + 3).filter(|_| bytes[at] == b'%');
        let hex = hex.and_then(|h| std::str::from_utf8(h).ok());
        match hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
            Some(byte) => {
                out.push(byte);
                at += 3;
            }
            None => {
                out.push(bytes[at]);
                at += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| text.into())
}

/// Check that a dataset can have this name.
pub fn check_slug(slug: &str) -> Result<()> {
    let wrong = |why: &str| Err(Error::InvalidName(format!("{slug:?} {why}")));
    let ends = |c: Option<char>| c.is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let letters = slug
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_');
    if slug.len() > 64 || !letters || !ends(slug.chars().next()) || !ends(slug.chars().last()) {
        return wrong(
            "cannot be a dataset's name: use 1 to 64 lowercase letters, digits, - and _, starting \
             and ending with a letter or digit",
        );
    }
    if RESERVED.contains(&slug) {
        return wrong("cannot be a dataset's name: Igloo uses it itself");
    }
    Ok(())
}

/// Check that a file's path in a dataset is relative and plain, without `.` or `..`.
pub fn check_path(path: &str) -> Result<()> {
    let plain = !path.is_empty()
        && !path.contains(|c: char| c == '\\' || c.is_ascii_control())
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."));
    if plain {
        return Ok(());
    }
    Err(Error::InvalidName(format!(
        "{path:?} is not a path a file can be used by"
    )))
}

/// Where a file with this path goes below `root`, with its folders made. Never outside, not even
/// through a link that is there already. `root` must exist.
pub(crate) fn place_below(root: &Path, path: &str) -> Result<PathBuf> {
    check_path(path)?;
    // On Windows, `C:x` is a path of its own, and so is an alternate stream.
    if cfg!(windows) && path.contains(':') {
        return Err(Error::InvalidName(format!("Windows has no file {path:?}")));
    }
    let real_root = root.canonicalize().map_err(|e| Error::file(root, e))?;
    let mut dir = real_root.clone();
    let (folders, name) = path.rsplit_once('/').unwrap_or(("", path));
    for part in folders.split('/').filter(|part| !part.is_empty()) {
        dir.push(part);
        match std::fs::create_dir(&dir) {
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => {
                return Err(Error::file(&dir, e));
            }
            _ => {}
        }
        dir = dir.canonicalize().map_err(|e| Error::file(&dir, e))?;
        if !dir.starts_with(&real_root) {
            return Err(Error::InvalidName(format!(
                "{path:?} would be saved outside {}, through a link there",
                root.display()
            )));
        }
    }
    Ok(dir.join(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        let read = |text: &str| text.parse::<Address>().map(|a| (a.origin(), a.to_string()));
        for (text, origin, shown) in [
            (
                "data.example.com",
                "https://data.example.com",
                "data.example.com",
            ),
            (
                "https://Data.Example.com/",
                "https://data.example.com",
                "data.example.com",
            ),
            (
                "data.example.com:8443",
                "https://data.example.com:8443",
                "data.example.com:8443",
            ),
            ("localhost:8080", "http://localhost:8080", "localhost:8080"),
            ("localhost:443", "http://localhost:443", "localhost:443"),
            (
                "https://localhost:8080",
                "https://localhost:8080",
                "https://localhost:8080",
            ),
            ("127.0.0.1:1", "http://127.0.0.1:1", "127.0.0.1:1"),
            ("http://192.168.1.5", "http://192.168.1.5", "192.168.1.5"),
            ("[::1]:80", "http://[::1]", "[::1]"),
        ] {
            assert_eq!(read(text).unwrap(), (origin.into(), shown.into()), "{text}");
            assert_eq!(read(shown).unwrap().0, origin, "{shown} reads back");
        }
        for wrong in [
            "",
            "http://data.example.com",
            "http://8.8.8.8",
            "ftp://localhost",
            "https://",
            "https://me:secret@data.example.com",
            "a b",
            "http://localhost.example.com",
        ] {
            assert!(read(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn places() {
        let read = |text: &str| {
            let place: Place = text.parse().unwrap();
            let instance = place.instance.map_or(String::new(), |a| a.to_string());
            let name = match place.kind {
                Kind::Dataset(slug) => slug,
                Kind::Share(secret) => format!("s/{secret}"),
            };
            (instance, name, place.path)
        };
        let is = |a: &str, b: &str, c: &str| (a.to_owned(), b.to_owned(), c.to_owned());
        assert_eq!(read("flows"), is("", "flows", ""));
        assert_eq!(
            read("flows/2026/may 1%20.csv"),
            is("", "flows", "2026/may 1%20.csv")
        );
        assert_eq!(
            read("data.example.com/flows"),
            is("data.example.com", "flows", "")
        );
        assert_eq!(
            read("localhost:8080/flows/a/"),
            is("localhost:8080", "flows", "a/")
        );
        assert_eq!(
            read("https://data.example.com/flows/a%20b/%C3%A9.csv?x=1"),
            is("data.example.com", "flows", "a b/é.csv")
        );
        assert_eq!(
            read("https://data.example.com/s/igs_abc/x.csv"),
            is("data.example.com", "s/igs_abc", "x.csv")
        );
        for wrong in [
            "",
            "Flows",
            "-a",
            "api",
            "s",
            "data.example.com",
            "flows/../x",
            "flows//x",
            "http://data.example.com/flows",
            "https://data.example.com/flows/%2e%2e/x",
            "flows/a\\b",
        ] {
            assert!(wrong.parse::<Place>().is_err(), "{wrong}");
        }
    }

    #[test]
    fn saved_files_stay_inside() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("out");
        std::fs::create_dir(&root).unwrap();
        assert!(
            place_below(&root, "a/b/c.csv")
                .unwrap()
                .ends_with("out/a/b/c.csv")
        );
        for wrong in ["../x", "/etc/x", "a/../../x", "", "a/./x"] {
            assert!(place_below(&root, wrong).is_err(), "{wrong}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.path(), root.join("link")).unwrap();
            assert!(place_below(&root, "link/x").is_err());
            assert!(place_below(&root, "link/new/x").is_err());
            assert!(!dir.path().join("new").exists());
        }
    }
}

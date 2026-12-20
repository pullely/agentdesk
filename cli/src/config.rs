//! Where the CLI keeps its settings and its sign-in.
//!
//! - `config.json`: the API and console URLs and the active organization. Not a secret.
//! - `credentials.json`: the session token, readable by you only (mode 0600 on Unix).
//!
//! Both live in `$DESKY_CONFIG_DIR`, else `$XDG_CONFIG_HOME/desky`, else
//! `~/.config/desky` (`%APPDATA%\desky` on Windows).

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

pub const DEFAULT_API_URL: &str = "https://api.desky.work";
pub const DEFAULT_CONSOLE_URL: &str = "https://app.desky.work";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct OrgRef {
    pub id: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Config {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub console_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub org: Option<OrgRef>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct UserRef {
    pub id: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Credentials {
    pub api_url: String,
    pub token: String,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub user: Option<UserRef>,
}

pub fn config_dir() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("DESKY_CONFIG_DIR").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    if cfg!(windows) {
        let base = dirs::config_dir().context("could not find the config directory")?;
        return Ok(base.join("desky"));
    }
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(xdg).join("desky"));
    }
    let home = dirs::home_dir().context("could not find your home directory")?;
    Ok(home.join(".config").join("desky"))
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<Option<T>> {
    match fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Ok(None),
        Ok(text) => {
            Ok(Some(serde_json::from_str(&text).with_context(|| {
                format!("could not read {}", path.display())
            })?))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("could not read {}", path.display())),
    }
}

/// Write via a temporary file and rename, so a crash never leaves half a file.
fn write_json<T: Serialize>(path: &Path, value: &T, secret: bool) -> Result<()> {
    let dir = path.parent().context("bad config path")?;
    fs::create_dir_all(dir).with_context(|| format!("could not create {}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let tmp = path.with_extension("json.tmp");
    {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(if secret { 0o600 } else { 0o644 });
        }
        #[cfg(not(unix))]
        let _ = secret;
        let mut f = opts
            .open(&tmp)
            .with_context(|| format!("could not write {}", tmp.display()))?;
        f.write_all(serde_json::to_string_pretty(value)?.as_bytes())?;
        f.write_all(b"\n")?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path).with_context(|| format!("could not write {}", path.display()))?;
    Ok(())
}

pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn open() -> Result<Self> {
        Ok(Self { dir: config_dir()? })
    }

    #[cfg(test)]
    pub fn at(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn config_path(&self) -> PathBuf {
        self.dir.join("config.json")
    }

    fn credentials_path(&self) -> PathBuf {
        self.dir.join("credentials.json")
    }

    pub fn config(&self) -> Result<Config> {
        Ok(read_json(&self.config_path())?.unwrap_or_default())
    }

    pub fn save_config(&self, config: &Config) -> Result<()> {
        write_json(&self.config_path(), config, false)
    }

    pub fn credentials(&self) -> Result<Option<Credentials>> {
        read_json(&self.credentials_path())
    }

    pub fn save_credentials(&self, creds: &Credentials) -> Result<()> {
        write_json(&self.credentials_path(), creds, true)
    }

    pub fn clear_credentials(&self) -> Result<bool> {
        match fs::remove_file(self.credentials_path()) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e).context("could not remove the stored sign-in"),
        }
    }
}

/// Trim a trailing slash so URLs join cleanly.
pub fn normalize_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_config_and_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::at(dir.path().join("desky"));
        assert_eq!(store.config().unwrap(), Config::default());
        assert!(store.credentials().unwrap().is_none());

        let cfg = Config {
            api_url: Some("https://api.example".into()),
            console_url: None,
            org: Some(OrgRef {
                id: "org_1".into(),
                slug: Some("acme".into()),
                name: None,
            }),
        };
        store.save_config(&cfg).unwrap();
        assert_eq!(store.config().unwrap(), cfg);

        let creds = Credentials {
            api_url: "https://api.example".into(),
            token: "sps_ses_x.y".into(),
            expires_at: None,
            user: None,
        };
        store.save_credentials(&creds).unwrap();
        assert_eq!(store.credentials().unwrap(), Some(creds));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(store.credentials_path())
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        assert!(store.clear_credentials().unwrap());
        assert!(!store.clear_credentials().unwrap());
    }

    #[test]
    fn normalizes_urls() {
        assert_eq!(
            normalize_url(" https://api.desky.work/ "),
            "https://api.desky.work"
        );
    }
}

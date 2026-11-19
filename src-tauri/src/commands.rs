use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use serde::{Deserialize, Serialize};

/// The currently running `aws sso login` process (if any), tagged with a generation id
/// so a stale poll loop can tell that its process was cancelled or replaced.
static SSO_CHILD: Mutex<Option<(u64, Child)>> = Mutex::new(None);
static SSO_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Serialize, Deserialize)]
pub struct Secret {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AwsProfile {
    pub name: String,
    /// Profile is configured for IAM Identity Center (has `sso_start_url` or `sso_session`).
    pub sso: bool,
}

/// Search common install locations for a binary and return its absolute path.
fn find_binary(name: &str) -> String {
    let candidates = [
        format!("/opt/homebrew/bin/{}", name),
        format!("/usr/local/bin/{}", name),
        format!("/opt/local/bin/{}", name),
        format!("/usr/bin/{}", name),
    ];
    for path in &candidates {
        if std::path::Path::new(path).exists() {
            return path.clone();
        }
    }
    name.to_string() // fall back to bare name and let PATH handle it
}

fn aws_env(cmd: &mut Command, profile: &str, region: &str) {
    // AWS SDK (both Python CLI and Go SDK used by chamber) needs HOME to find ~/.aws/
    if let Ok(home) = std::env::var("HOME") {
        cmd.env("HOME", &home);
    }
    // Tell the Go AWS SDK to load ~/.aws/config (required for SSO profiles)
    cmd.env("AWS_SDK_LOAD_CONFIG", "1");
    if !profile.is_empty() {
        cmd.env("AWS_PROFILE", profile);
    }
    if !region.is_empty() {
        cmd.env("AWS_DEFAULT_REGION", region);
        cmd.env("AWS_REGION", region);
    }
}

fn run_cmd(binary: &str, args: &[&str], profile: &str, region: &str) -> Result<String, String> {
    let bin = find_binary(binary);
    let mut cmd = Command::new(&bin);
    cmd.args(args);
    aws_env(&mut cmd, profile, region);

    let output = cmd
        .output()
        .map_err(|e| format!("Failed to run {}: {}", binary, e))?;

    if output.status.success() {
        Ok(strip_ansi(&String::from_utf8_lossy(&output.stdout)))
    } else {
        let stderr = strip_ansi(&String::from_utf8_lossy(&output.stderr));
        let stdout = strip_ansi(&String::from_utf8_lossy(&output.stdout));
        Err(if stderr.trim().is_empty() { stdout } else { stderr })
    }
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for ch in chars.by_ref() {
                if ch.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Decode a value from `chamber export --format dotenv`.
///
/// Chamber wraps every value in double quotes and backslash-escapes `\\`, `"`, `$`,
/// `` ` `` (and `!`), writing newlines / carriage returns as `\n` / `\r`.
fn parse_dotenv_value(raw: &str) -> String {
    let is_quoted = |q: char| raw.len() >= 2 && raw.starts_with(q) && raw.ends_with(q);
    if is_quoted('"') {
        unescape_double_quoted(&raw[1..raw.len() - 1])
    } else if is_quoted('\'') {
        raw[1..raw.len() - 1].to_string()
    } else {
        raw.to_string()
    }
}

fn unescape_double_quoted(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some(other) => out.push(other),
            None => out.push('\\'),
        }
    }
    out
}

#[tauri::command]
pub fn get_profile_region(profile: String) -> Option<String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let config_path = format!("{}/.aws/config", home);
    let content = std::fs::read_to_string(&config_path).ok()?;

    let target_header1 = format!("[profile {}]", profile);
    let target_header2 = format!("[{}]", profile); // default profile uses [default]

    let mut in_section = false;
    for line in content.lines() {
        let line = line.trim();
        if line == target_header1 || line == target_header2 {
            in_section = true;
            continue;
        }
        if in_section {
            if line.starts_with('[') {
                break; // next section started
            }
            if let Some(val) = line.strip_prefix("region") {
                let val = val.trim_start_matches(|c: char| c == ' ' || c == '=').trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

/// Parse an INI section header into a profile name, skipping non-profile sections
/// such as `[sso-session foo]` and `[services foo]`.
fn profile_name_from_header(line: &str) -> Option<String> {
    if !(line.starts_with('[') && line.ends_with(']')) {
        return None;
    }
    let inner = line[1..line.len() - 1].trim();
    if inner.starts_with("sso-session ") || inner.starts_with("services ") {
        return None;
    }
    Some(inner.strip_prefix("profile ").unwrap_or(inner).trim().to_string())
}

#[tauri::command]
pub fn list_aws_profiles() -> Result<Vec<AwsProfile>, String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let config_path = format!("{}/.aws/config", home);
    let credentials_path = format!("{}/.aws/credentials", home);

    let mut profiles = std::collections::HashSet::new();
    let mut sso_profiles = std::collections::HashSet::new();

    for path in [&config_path, &credentials_path] {
        if let Ok(content) = std::fs::read_to_string(path) {
            let mut current: Option<String> = None;
            for line in content.lines() {
                let line = line.trim();
                if line.starts_with('[') {
                    current = profile_name_from_header(line);
                    if let Some(name) = &current {
                        profiles.insert(name.clone());
                    }
                    continue;
                }
                if let Some(name) = &current {
                    let key = line.split('=').next().unwrap_or("").trim();
                    if key == "sso_start_url" || key == "sso_session" {
                        sso_profiles.insert(name.clone());
                    }
                }
            }
        }
    }

    let mut result: Vec<AwsProfile> = profiles
        .into_iter()
        .map(|name| AwsProfile { sso: sso_profiles.contains(&name), name })
        .collect();
    result.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(result)
}

#[tauri::command]
pub async fn list_services(profile: String, region: String) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        let output = run_cmd("chamber", &["list-services"], &profile, &region)?;
        let services: Vec<String> = output
            .lines()
            .map(|s| s.trim().to_string())
            // "Service" is the column header chamber prints on the first line
            .filter(|s| !s.is_empty() && s != "Service")
            .collect();
        Ok(services)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_secrets(service: String, profile: String, region: String) -> Result<Vec<Secret>, String> {
    tokio::task::spawn_blocking(move || {
        let output = run_cmd("chamber", &["export", "--format", "dotenv", &service], &profile, &region)?;
        let mut secrets = Vec::new();
        for line in output.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some(pos) = line.find('=') {
                let key = line[..pos].to_string();
                let raw_value = &line[pos + 1..];
                let value = parse_dotenv_value(raw_value);
                secrets.push(Secret { key, value });
            }
        }
        secrets.sort_by(|a, b| a.key.cmp(&b.key));
        Ok(secrets)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_secret(
    service: String,
    key: String,
    value: String,
    profile: String,
    region: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        run_cmd("chamber", &["write", &service, &key, &value], &profile, &region)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_secret(service: String, key: String, profile: String, region: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        run_cmd("chamber", &["delete", &service, &key], &profile, &region)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_env(service: String, profile: String, region: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        run_cmd("chamber", &["export", "--format", "dotenv", &service], &profile, &region)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn check_aws_auth(profile: String, region: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let result = run_cmd(
            "aws",
            &["sts", "get-caller-identity", "--query", "Account", "--output", "text"],
            &profile,
            &region,
        )?;
        Ok(result.trim().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn aws_sso_login(profile: String, region: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let bin = find_binary("aws");
        let mut cmd = Command::new(&bin);
        cmd.args(["sso", "login", "--profile", &profile])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        aws_env(&mut cmd, &profile, &region);

        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed to run aws sso login: {}", e))?;

        let generation = SSO_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
        {
            let mut slot = SSO_CHILD.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((_, mut previous)) = slot.take() {
                let _ = previous.kill();
                let _ = previous.wait();
            }
            *slot = Some((generation, child));
        }

        // Poll instead of blocking on wait() so cancel_sso_login can kill the process.
        loop {
            {
                let mut slot = SSO_CHILD.lock().unwrap_or_else(|e| e.into_inner());
                let finished = match slot.as_mut() {
                    Some((id, child)) if *id == generation => child
                        .try_wait()
                        .map_err(|e| format!("Failed to wait for aws sso login: {}", e))?
                        .is_some(),
                    _ => return Err("SSO login cancelled".to_string()),
                };
                if finished {
                    let (_, child) = slot.take().expect("checked above");
                    drop(slot);
                    let output = child
                        .wait_with_output()
                        .map_err(|e| format!("Failed to read aws sso login output: {}", e))?;
                    let stdout = strip_ansi(&String::from_utf8_lossy(&output.stdout));
                    let stderr = strip_ansi(&String::from_utf8_lossy(&output.stderr));
                    let combined = format!("{}{}", stdout, stderr).trim().to_string();
                    return if output.status.success() {
                        Ok(combined)
                    } else {
                        Err(if combined.is_empty() { "SSO login failed".to_string() } else { combined })
                    };
                }
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cancel_sso_login() {
    let mut slot = SSO_CHILD.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, mut child)) = slot.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::parse_dotenv_value;

    #[test]
    fn unescapes_chamber_dotenv_values() {
        assert_eq!(parse_dotenv_value(r#""pa\$word""#), "pa$word");
        assert_eq!(parse_dotenv_value(r#""a\\b""#), "a\\b");
        assert_eq!(parse_dotenv_value(r#""say \"hi\"""#), "say \"hi\"");
        assert_eq!(parse_dotenv_value(r#""\`cmd\`""#), "`cmd`");
        assert_eq!(parse_dotenv_value(r#""line1\nline2\r""#), "line1\nline2\r");
        assert_eq!(parse_dotenv_value(r#""wow\!""#), "wow!");
        assert_eq!(parse_dotenv_value(r#""""#), "");
    }

    #[test]
    fn leaves_unquoted_and_single_quoted_values_alone() {
        assert_eq!(parse_dotenv_value("plain"), "plain");
        assert_eq!(parse_dotenv_value(r#"'pa\$word'"#), r#"pa\$word"#);
        assert_eq!(parse_dotenv_value(r#"""#), r#"""#);
    }
}

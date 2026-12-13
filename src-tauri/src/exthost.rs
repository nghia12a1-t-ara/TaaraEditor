//! Extension host support: finds (or installs) Node.js and tells the front
//! end where the host script and the per-extension storage live. The host
//! process itself runs through the line bridge in `process.rs` (`proc_start`).

use crate::fs_cmds::display_path;
use crate::lsp::{hide_window, on_path, tools_dir};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Manager};

/// Oldest Node.js major version the host supports.
const MIN_NODE_MAJOR: u32 = 18;
/// Release line installed when the machine has no usable Node.js.
const NODE_LINE: &str = "latest-v22.x";

#[derive(Serialize, Clone)]
pub struct NodeInfo {
    pub path: String,
    pub version: String,
    /// "PATH" or "Taara" (downloaded into the tools folder).
    pub source: String,
}

#[derive(Serialize)]
pub struct HostPaths {
    /// `exthost/host.js` (bundled resource).
    pub script: String,
    /// Root for globalStorage / workspaceStorage / logs of extensions.
    pub storage: String,
}

fn node_version(path: &Path) -> Option<(u32, String)> {
    let out = hide_window(Command::new(path).arg("--version")).stdin(Stdio::null()).output().ok()?;
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let major = v.strip_prefix('v')?.split('.').next()?.parse().ok()?;
    Some((major, v))
}

/// `<tools>/node-v*-win-x64/node.exe`, newest first.
fn installed_nodes(tools: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = fs::read_dir(tools)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().starts_with("node-v"))
        .map(|e| e.path().join(if cfg!(windows) { "node.exe" } else { "bin/node" }))
        .filter(|p| p.is_file())
        .collect();
    found.sort();
    found.reverse();
    found
}

fn find_node(tools: &Path) -> Option<NodeInfo> {
    let candidates = installed_nodes(tools)
        .into_iter()
        .map(|p| (p, "Taara"))
        .chain(on_path(if cfg!(windows) { "node.exe" } else { "node" }).map(|p| (p, "PATH")));
    // Prefer our own copy (known version), then whatever is on PATH.
    for (path, source) in candidates {
        if let Some((major, version)) = node_version(&path) {
            if major >= MIN_NODE_MAJOR {
                return Some(NodeInfo { path: display_path(&path), version, source: source.into() });
            }
        }
    }
    None
}

#[tauri::command]
pub async fn node_find(app: AppHandle) -> Result<Option<NodeInfo>, String> {
    let tools = tools_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || find_node(&tools)).await.map_err(|e| e.to_string())
}

/// The current Node.js 22 LTS build whose file name ends with `suffix`
/// (e.g. `-win-x64.zip`, `-linux-x64.tar.gz`): (url, sha256, file name).
pub(crate) fn node_release(agent: &ureq::Agent, suffix: &str) -> Result<(String, String, String), String> {
    let base = format!("https://nodejs.org/dist/{NODE_LINE}");
    let sums = agent
        .get(&format!("{base}/SHASUMS256.txt"))
        .call()
        .map_err(crate::marketplace::http_error)?
        .into_string()
        .map_err(|e| e.to_string())?;
    let (digest, file) = sums
        .lines()
        .filter_map(|l| l.split_once("  "))
        .find(|(_, f)| f.starts_with("node-v") && f.ends_with(suffix) && !f.contains('/'))
        .ok_or_else(|| format!("No Node.js build ending in {suffix} is listed in the release"))?;
    if digest.len() != 64 || !digest.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid checksum in SHASUMS256.txt".into());
    }
    Ok((format!("{base}/{file}"), digest.to_ascii_lowercase(), file.to_string()))
}

/// Download the current Node.js 22 LTS for Windows from nodejs.org, verified
/// against the release's SHASUMS256.txt.
#[tauri::command]
pub async fn node_install(app: AppHandle) -> Result<NodeInfo, String> {
    let tools = tools_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
        let agent = crate::marketplace::agent();
        let (url, digest, file) = node_release(&agent, &format!("-win-{arch}.zip"))?;
        let zip_path = tools.join(".download-node.zip");
        let result = crate::marketplace::download_verified(&agent, &url, &digest, &zip_path, 200 * 1024 * 1024)
            .and_then(|_| crate::marketplace::extract_zip(&zip_path, &tools));
        let _ = fs::remove_file(&zip_path);
        result?;
        let path = tools.join(file.trim_end_matches(".zip")).join("node.exe");
        let (_, version) = node_version(&path).ok_or("The downloaded Node.js does not run")?;
        Ok(NodeInfo { path: display_path(&path), version, source: "Taara".into() })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn exthost_paths(app: AppHandle) -> Result<HostPaths, String> {
    let script = host_script(&app)?;
    let storage = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("ext-storage");
    fs::create_dir_all(&storage).map_err(|e| e.to_string())?;
    Ok(HostPaths { script: display_path(&script), storage: display_path(&storage) })
}

/// `exthost/host.js` (the bundled resource, or the source tree in debug builds).
pub(crate) fn host_script(app: &AppHandle) -> Result<PathBuf, String> {
    app
        .path()
        .resolve("exthost/host.js", tauri::path::BaseDirectory::Resource)
        .ok()
        .filter(|p| p.is_file())
        // Debug builds: fall back to the source tree.
        .or_else(|| {
            cfg!(debug_assertions)
                .then(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("exthost").join("host.js"))
                .filter(|p| p.is_file())
        })
        .ok_or_else(|| "Extension host script (exthost/host.js) is missing from the installation".to_string())
}

/// `vscode.env.openExternal`: open a web / mail link with the default handler.
#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) || url.chars().any(char::is_control) {
        return Err(format!("Refusing to open {url}"));
    }
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("rundll32.exe");
        c.args(["url.dll,FileProtocolHandler", &url]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" });
        c.arg(&url);
        c
    };
    hide_window(&mut cmd).spawn().map(|_| ()).map_err(|e| e.to_string())
}

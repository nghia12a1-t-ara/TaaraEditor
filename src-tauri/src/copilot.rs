//! GitHub Copilot: installs the official Copilot Language Server
//! (`@github/copilot-language-server` from registry.npmjs.org, MIT licensed,
//! made for editors other than VS Code). It runs with Node.js over the LSP
//! bridge in lsp.rs; the editor side is src/copilot.ts.
//!
//! The download is checked against the sha512 `integrity` npm publishes.

use crate::fs_cmds::display_path;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha512};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

const PACKAGE: &str = "@github/copilot-language-server";
const REGISTRY: &str = "https://registry.npmjs.org";
const MAX_BYTES: u64 = 400 * 1024 * 1024;

#[derive(Serialize)]
pub struct CopilotServer {
    /// `dist/language-server.js`, run with Node.js 20.8+.
    pub script: String,
    pub version: String,
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::lsp::tools_dir(app)?.join("copilot-language-server"))
}

fn version_key(v: &str) -> Vec<u64> {
    v.split(['.', '-']).map(|p| p.parse().unwrap_or(0)).collect()
}

/// Newest installed version: `<root>/<version>/package/dist/language-server.js`.
fn find(root: &Path) -> Option<CopilotServer> {
    let mut found: Vec<(String, PathBuf)> = fs::read_dir(root)
        .ok()?
        .filter_map(Result::ok)
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path().join("package").join("dist").join("language-server.js")))
        .filter(|(n, p)| !n.starts_with('.') && p.is_file())
        .collect();
    found.sort_by_key(|(n, _)| version_key(n));
    found.pop().map(|(version, p)| CopilotServer { script: display_path(&p), version })
}

#[tauri::command]
pub fn copilot_find(app: AppHandle) -> Result<Option<CopilotServer>, String> {
    Ok(find(&root(&app)?))
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64(bytes: &[u8]) -> String {
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(B64[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Download and unpack the latest release (replaces older versions).
#[tauri::command]
pub async fn copilot_install(app: AppHandle) -> Result<CopilotServer, String> {
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let agent = crate::marketplace::agent();
        let meta: Value = agent
            .get(&format!("{REGISTRY}/{PACKAGE}/latest"))
            .call()
            .map_err(|e| format!("Cannot reach registry.npmjs.org: {e}"))?
            .into_json()
            .map_err(|e| e.to_string())?;
        let version = meta.get("version").and_then(Value::as_str).ok_or("No version in the npm metadata")?.to_string();
        if !version.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
            return Err(format!("Unexpected version '{version}'"));
        }
        let tarball = meta.pointer("/dist/tarball").and_then(Value::as_str).ok_or("No tarball in the npm metadata")?;
        if !tarball.starts_with(&format!("{REGISTRY}/{PACKAGE}/-/")) {
            return Err(format!("Unexpected download location: {tarball}"));
        }
        let integrity = meta.pointer("/dist/integrity").and_then(Value::as_str).unwrap_or_default();
        let expected = integrity.strip_prefix("sha512-").ok_or("npm did not publish a sha512 checksum")?.to_string();

        let resp = agent.get(tarball).call().map_err(|e| format!("Download failed: {e}"))?;
        let mut bytes = Vec::new();
        resp.into_reader().take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|e| format!("Download failed: {e}"))?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err("The download is too large".into());
        }
        if base64(&Sha512::digest(&bytes)) != expected {
            return Err("Checksum mismatch: the download was corrupted or tampered with".into());
        }

        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let staging = root.join(format!(".installing-{version}"));
        let _ = fs::remove_dir_all(&staging);
        fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        // unpack_in refuses entries that would land outside `staging`.
        let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(bytes.as_slice()));
        let unpack = (|| -> Result<(), String> {
            for entry in ar.entries().map_err(|e| e.to_string())? {
                let mut entry = entry.map_err(|e| e.to_string())?;
                entry.unpack_in(&staging).map_err(|e| e.to_string())?;
            }
            Ok(())
        })();
        if let Err(e) = unpack {
            let _ = fs::remove_dir_all(&staging);
            return Err(format!("Unpacking failed: {e}"));
        }
        // Keep only the new version (older ones may be in use by a running server: ignore errors).
        for e in fs::read_dir(&root).into_iter().flatten().filter_map(Result::ok) {
            if e.path() != staging {
                let _ = fs::remove_dir_all(e.path());
            }
        }
        let target = root.join(&version);
        fs::rename(&staging, &target).map_err(|e| e.to_string())?;
        find(&root).ok_or_else(|| "The Copilot language server is missing from the download".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_the_standard() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn versions_sort_numerically() {
        assert!(version_key("1.576.0") > version_key("1.99.0"));
    }
}

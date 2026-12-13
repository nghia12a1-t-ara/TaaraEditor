//! Remote extension host (like VS Code Remote-SSH): Taara's extension host runs
//! with Node.js on the SSH host, so extensions see the host's files, tools and
//! processes. Everything lives in `~/.taara-server` on the host:
//!
//!   node-v*-linux-*/        Node.js, only when the host has no Node 18+
//!   host-<hash>/            the exthost scripts of this Taara build
//!   extensions/<id>-<ver>/  extensions: the Linux build from Open VSX for
//!                           platform-specific ones, otherwise a copy of this PC's
//!   data/                   globalStorage / workspaceStorage / logs
//!
//! The host process talks over the exec channel's stdin/stdout with the same
//! `proc://line` / `proc://exit` events as local processes (process.rs).

use crate::remote::{conn, exec_on, sh_quote, Conn, RemoteState};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

/// Ids of remote processes are offset so they never collide with local ones
/// (both use the `proc://` events).
const PROC_BASE: u32 = 1 << 30;
const MIN_NODE_MAJOR: u32 = 18;

#[derive(Deserialize)]
pub struct ExtRef {
    pub id: String,
    pub version: String,
    /// Local folder of the installed extension.
    pub path: String,
}

#[derive(Serialize)]
pub struct RemoteExt {
    pub id: String,
    /// Folder on the host.
    pub path: String,
    /// Local folder with the same files (webview resources are served from it).
    pub local: String,
}

#[derive(Serialize)]
pub struct RemoteHost {
    pub node: String,
    pub node_version: String,
    pub script: String,
    pub storage: String,
    pub home: String,
    pub extensions: Vec<RemoteExt>,
}

fn progress(app: &AppHandle, message: impl Into<String>) {
    let _ = app.emit("remote-host://progress", message.into());
}

/// Run a POSIX sh script whatever the user's login shell is.
async fn sh(c: &Conn, script: &str) -> Result<crate::remote::ExecResult, String> {
    exec_on(c, format!("/bin/sh -c {}", sh_quote(script))).await
}

async fn sh_ok(c: &Conn, script: &str, what: &str) -> Result<String, String> {
    let r = sh(c, script).await?;
    if r.code != Some(0) {
        return Err(format!("{what} failed on the host: {}", r.stderr.trim().lines().last().unwrap_or("unknown error")));
    }
    Ok(r.stdout)
}

async fn upload(c: &Conn, remote: &str, bytes: &[u8]) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let mut f = c.sftp.create(remote.to_string()).await.map_err(|e| format!("Cannot write {remote}: {e}"))?;
    for chunk in bytes.chunks(64 * 1024) {
        f.write_all(chunk).await.map_err(|e| format!("Upload of {remote} failed: {e}"))?;
    }
    f.shutdown().await.map_err(|e| e.to_string())
}

fn sha256_file(p: &Path) -> Option<String> {
    let mut f = fs::File::open(p).ok()?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(format!("{:x}", h.finalize()))
}

// ------------------------------------------------------------------ archives

fn tar_header(size: u64) -> tar::Header {
    let mut h = tar::Header::new_gnu();
    h.set_size(size);
    // Native tools inside extensions must stay executable; Windows has no mode bits.
    h.set_mode(0o755);
    h.set_mtime(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0));
    h.set_entry_type(tar::EntryType::Regular);
    h
}

/// tar.gz of a local folder (forward-slash names, regular files only).
fn tar_dir(dir: &Path) -> Result<Vec<u8>, String> {
    let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    let mut tar = tar::Builder::new(gz);
    let mut stack = vec![(dir.to_path_buf(), String::new())];
    while let Some((path, rel)) = stack.pop() {
        for e in fs::read_dir(&path).map_err(|e| e.to_string())?.filter_map(Result::ok) {
            let name = e.file_name().to_string_lossy().into_owned();
            let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let ft = e.file_type().map_err(|e| e.to_string())?;
            if ft.is_dir() {
                stack.push((e.path(), child_rel));
            } else if ft.is_file() {
                let data = fs::read(e.path()).map_err(|e| e.to_string())?;
                let mut h = tar_header(data.len() as u64);
                tar.append_data(&mut h, &child_rel, data.as_slice()).map_err(|e| e.to_string())?;
            }
        }
    }
    tar.into_inner().and_then(|gz| gz.finish()).map_err(|e| e.to_string())
}

/// tar.gz of the `extension/` folder of a .vsix.
fn tar_vsix(vsix: &Path) -> Result<Vec<u8>, String> {
    let mut zip = zip::ZipArchive::new(fs::File::open(vsix).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    let mut tar = tar::Builder::new(gz);
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let Some(rel) = entry.enclosed_name().and_then(|p| p.strip_prefix("extension").ok().map(Path::to_path_buf)) else { continue };
        let rel: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
        if rel.is_empty() {
            continue;
        }
        let mut data = Vec::new();
        entry.read_to_end(&mut data).map_err(|e| e.to_string())?;
        let mut h = tar_header(data.len() as u64);
        tar.append_data(&mut h, rel.join("/"), data.as_slice()).map_err(|e| e.to_string())?;
    }
    tar.into_inner().and_then(|gz| gz.finish()).map_err(|e| e.to_string())
}

/// (name, contents) of each exthost script.
type HostFiles = Vec<(String, Vec<u8>)>;

/// Hash of the exthost scripts: a new Taara build gets a fresh host folder.
fn host_files(dir: &Path) -> Result<(String, HostFiles), String> {
    let mut files = Vec::new();
    for e in fs::read_dir(dir).map_err(|e| e.to_string())?.filter_map(Result::ok) {
        let name = e.file_name().to_string_lossy().into_owned();
        if e.path().is_file() && (name.ends_with(".js") || name.ends_with(".json")) {
            files.push((name, fs::read(e.path()).map_err(|e| e.to_string())?));
        }
    }
    files.sort();
    let mut h = Sha256::new();
    for (n, b) in &files {
        h.update(n.as_bytes());
        h.update(b);
    }
    Ok((format!("{:x}", h.finalize())[..12].to_string(), files))
}

fn safe_name(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect()
}

// ------------------------------------------------------------------ prepare

/// Make sure the host has Node.js, this build's exthost scripts and the given
/// extensions; returns where everything is.
#[tauri::command]
pub async fn ssh_host_prepare(app: AppHandle, state: tauri::State<'_, Arc<RemoteState>>, id: u32, extensions: Vec<ExtRef>) -> Result<RemoteHost, String> {
    let c = conn(&state, id).await?;
    progress(&app, "Checking the remote host…");
    let probe = sh_ok(
        &c,
        r#"uname -s; uname -m; printf '%s\n' "$HOME"
mkdir -p "$HOME/.taara-server/extensions" "$HOME/.taara-server/data"
for n in "$HOME"/.taara-server/node-v*/bin/node "$(command -v node 2>/dev/null)"; do
  [ -n "$n" ] && [ -x "$n" ] && echo "NODE $n $("$n" --version 2>/dev/null)"
done
for f in "$HOME"/.taara-server/host-*/host.js "$HOME"/.taara-server/extensions/*/.taara-ok; do [ -f "$f" ] && echo "HAVE $f"; done
true"#,
        "Checking the host",
    )
    .await?;
    let lines: Vec<&str> = probe.lines().map(|l| l.trim_end_matches('\r')).collect();
    let (os, machine, home) = match lines.as_slice() {
        [os, m, h, ..] => (os.to_string(), m.to_string(), h.to_string()),
        _ => return Err("Unexpected answer from the host".into()),
    };
    if os != "Linux" {
        return Err(format!("Extensions can run on Linux hosts only (this host runs {os})"));
    }
    let arch = match machine.as_str() {
        "x86_64" | "amd64" => "x64",
        "aarch64" | "arm64" => "arm64",
        m => return Err(format!("Unsupported host architecture: {m}")),
    };
    let have: Vec<&str> = lines.iter().filter_map(|l| l.strip_prefix("HAVE ")).collect();
    let server = format!("{home}/.taara-server");

    // 1. Node.js
    let mut node = lines.iter().filter_map(|l| l.strip_prefix("NODE ")).find_map(|l| {
        let (path, version) = l.rsplit_once(' ')?;
        let major: u32 = version.strip_prefix('v')?.split('.').next()?.parse().ok()?;
        (major >= MIN_NODE_MAJOR).then(|| (path.to_string(), version.to_string()))
    });
    if node.is_none() {
        node = Some(install_node(&app, &c, &server, arch).await?);
    }
    let (node, node_version) = node.unwrap();

    // 2. Extension host scripts
    let script_dir = crate::exthost::host_script(&app)?.parent().map(Path::to_path_buf).ok_or("bad host path")?;
    let (hash, files) = tauri::async_runtime::spawn_blocking(move || host_files(&script_dir)).await.map_err(|e| e.to_string())??;
    let host_dir = format!("{server}/host-{hash}");
    if !have.contains(&format!("{host_dir}/host.js").as_str()) {
        progress(&app, "Copying the extension host to the remote host…");
        let tmp = format!("{host_dir}.tmp");
        sh_ok(&c, &format!("rm -rf {0} && mkdir -p {0}", sh_quote(&tmp)), "Creating the host folder").await?;
        for (name, bytes) in &files {
            upload(&c, &format!("{tmp}/{name}"), bytes).await?;
        }
        sh_ok(&c, &format!("rm -rf {1} && mv {0} {1}", sh_quote(&tmp), sh_quote(&host_dir)), "Installing the host").await?;
    }

    // 3. Extensions
    let target = format!("linux-{arch}");
    let mut out = Vec::new();
    for e in extensions {
        let name = safe_name(&format!("{}-{}", e.id, e.version));
        let dir = format!("{server}/extensions/{name}");
        if !have.contains(&format!("{dir}/.taara-ok").as_str()) {
            progress(&app, format!("Installing {} on the remote host…", e.id));
            let (id, version, local, target) = (e.id.clone(), e.version.clone(), PathBuf::from(&e.path), target.clone());
            let tools = crate::lsp::tools_dir(&app)?;
            let archive = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
                let tmp = tools.join(format!(".remote-{}.vsix", safe_name(&id)));
                let agent = crate::marketplace::agent();
                let r = match crate::marketplace::platform_vsix(&agent, &id, &version, &target, &tmp) {
                    Ok(true) => tar_vsix(&tmp),
                    _ => tar_dir(&local),
                };
                let _ = fs::remove_file(&tmp);
                r
            })
            .await
            .map_err(|e| e.to_string())??;
            let up = format!("{server}/extensions/.upload-{name}.tar.gz");
            upload(&c, &up, &archive).await?;
            sh_ok(
                &c,
                &format!("rm -rf {d} && mkdir -p {d} && tar xzf {u} -C {d} && rm -f {u} && touch {d}/.taara-ok", d = sh_quote(&dir), u = sh_quote(&up)),
                &format!("Unpacking {}", e.id),
            )
            .await?;
        }
        out.push(RemoteExt { id: e.id, path: dir, local: e.path });
    }
    Ok(RemoteHost { node, node_version, script: format!("{host_dir}/host.js"), storage: format!("{server}/data"), home, extensions: out })
}

/// Node.js 22 for Linux from nodejs.org (checksum verified, cached on this PC),
/// copied to the host. The host may have no internet access.
async fn install_node(app: &AppHandle, c: &Conn, server: &str, arch: &str) -> Result<(String, String), String> {
    progress(app, "Downloading Node.js for the remote host…");
    let cache = crate::lsp::tools_dir(app)?.join("remote-node");
    let suffix = format!("-linux-{arch}.tar.gz");
    let (path, file) = tauri::async_runtime::spawn_blocking(move || -> Result<(PathBuf, String), String> {
        fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
        let agent = crate::marketplace::agent();
        let (url, digest, file) = crate::exthost::node_release(&agent, &suffix)?;
        let path = cache.join(&file);
        if sha256_file(&path).as_deref() != Some(digest.as_str()) {
            crate::marketplace::download_verified(&agent, &url, &digest, &path, 200 * 1024 * 1024)?;
        }
        Ok((path, file))
    })
    .await
    .map_err(|e| e.to_string())??;
    progress(app, "Copying Node.js to the remote host…");
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    let up = format!("{server}/.node.tar.gz");
    upload(c, &up, &bytes).await?;
    let dir = format!("{server}/{}", file.trim_end_matches(".tar.gz"));
    sh_ok(c, &format!("cd {} && tar xzf .node.tar.gz && rm -f .node.tar.gz", sh_quote(server)), "Unpacking Node.js").await?;
    let node = format!("{dir}/bin/node");
    let r = sh(c, &format!("{} --version", sh_quote(&node))).await?;
    if r.code != Some(0) {
        return Err(format!(
            "Node.js does not run on the host ({}). Install Node.js 18 or newer on the host and connect again.",
            r.stderr.trim().lines().next().unwrap_or("unknown error")
        ));
    }
    Ok((node, r.stdout.trim().to_string()))
}

// ------------------------------------------------------------------ process bridge

#[derive(Serialize, Clone)]
struct ProcLine {
    id: u32,
    stream: &'static str,
    line: String,
}

#[derive(Serialize, Clone)]
struct ProcExit {
    id: u32,
    code: Option<i32>,
}

fn emit_lines(app: &AppHandle, id: u32, stream: &'static str, buf: &mut Vec<u8>, all: bool) {
    while let Some(i) = buf.iter().position(|&b| b == b'\n') {
        let line: Vec<u8> = buf.drain(..=i).collect();
        let line = String::from_utf8_lossy(&line).trim_end_matches(['\r', '\n']).to_string();
        let _ = app.emit("proc://line", ProcLine { id, stream, line });
    }
    if all && !buf.is_empty() {
        let line = String::from_utf8_lossy(buf).into_owned();
        buf.clear();
        let _ = app.emit("proc://line", ProcLine { id, stream, line });
    }
}

/// Run `command` on the host; stdout/stderr lines arrive as `proc://line`.
#[tauri::command]
pub async fn ssh_proc_start(app: AppHandle, state: tauri::State<'_, Arc<RemoteState>>, id: u32, command: String) -> Result<u32, String> {
    let c = conn(&state, id).await?;
    let channel = c.handle.channel_open_session().await.map_err(|e| e.to_string())?;
    channel.exec(true, command).await.map_err(|e| e.to_string())?;
    let (mut reader, writer) = channel.split();
    let pid = PROC_BASE + state.new_id();
    state.procs.lock().await.insert(pid, writer);
    let state_ref = state.inner().clone();
    tokio::spawn(async move {
        let (mut out, mut err, mut code) = (Vec::new(), Vec::new(), None);
        while let Some(msg) = reader.wait().await {
            match msg {
                russh::ChannelMsg::Data { data } => {
                    out.extend_from_slice(&data);
                    emit_lines(&app, pid, "out", &mut out, false);
                }
                russh::ChannelMsg::ExtendedData { data, .. } => {
                    err.extend_from_slice(&data);
                    emit_lines(&app, pid, "err", &mut err, false);
                }
                russh::ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status as i32),
                _ => {}
            }
        }
        emit_lines(&app, pid, "out", &mut out, true);
        emit_lines(&app, pid, "err", &mut err, true);
        state_ref.procs.lock().await.remove(&pid);
        let _ = app.emit("proc://exit", ProcExit { id: pid, code });
    });
    Ok(pid)
}

#[tauri::command]
pub async fn ssh_proc_write(state: tauri::State<'_, Arc<RemoteState>>, id: u32, text: String) -> Result<(), String> {
    let procs = state.procs.lock().await;
    let w = procs.get(&id).ok_or("The remote process has exited")?;
    w.data_bytes(text.into_bytes()).await.map_err(|e| e.to_string())
}

/// Close stdin (the extension host exits on end of input) and the channel.
#[tauri::command]
pub async fn ssh_proc_kill(state: tauri::State<'_, Arc<RemoteState>>, id: u32) -> Result<(), String> {
    if let Some(w) = state.procs.lock().await.remove(&id) {
        let _ = w.eof().await;
        let _ = w.close().await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archives_a_folder_with_forward_slashes() {
        let dir = std::env::temp_dir().join(format!("taara-tar-test-{}", std::process::id()));
        fs::create_dir_all(dir.join("a").join("b")).unwrap();
        fs::write(dir.join("a").join("b").join("x.txt"), b"hello").unwrap();
        fs::write(dir.join("top.js"), b"1").unwrap();
        let bytes = tar_dir(&dir).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(bytes.as_slice()));
        let mut names: Vec<String> = ar.entries().unwrap().map(|e| e.unwrap().path().unwrap().to_string_lossy().replace('\\', "/")).collect();
        names.sort();
        assert_eq!(names, vec!["a/b/x.txt", "top.js"]);
    }

    #[test]
    fn names_are_safe_for_the_shell() {
        assert_eq!(safe_name("cr7.lupa-copilot-helper-1.0.4"), "cr7.lupa-copilot-helper-1.0.4");
        assert_eq!(safe_name("a b/$x"), "a_b__x");
    }
}

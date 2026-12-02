//! `taara-webview` URI scheme for extension webviews (Windows origin:
//! `http://taara-webview.localhost`). Webviews are iframes on this origin,
//! separate from the app's, so their content can't reach the editor or IPC.
//!
//!   /view/<handle>            the webview's HTML (set by the front end)
//!   /__taara/bootstrap.js     acquireVsCodeApi(), messaging, theme variables
//!   /res/<c:/path/to/file>    a file inside the extensions folder or the
//!                             webview's localResourceRoots

use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::http::{Request, Response, StatusCode};
use tauri::{AppHandle, Manager};

const BOOTSTRAP: &str = include_str!("webview_bootstrap.js");

#[derive(Default)]
pub struct WebviewState {
    docs: Mutex<HashMap<String, Doc>>,
    /// Set while the extension host runs on an SSH host (remote_host.rs).
    remote: Mutex<Option<RemoteRes>>,
}

struct Doc {
    html: String,
    roots: Vec<PathBuf>,
    /// localResourceRoots on the SSH host (POSIX paths).
    remote_roots: Vec<String>,
}

/// Webview resources of a remote extension host: `/res/home/u/x.css`.
struct RemoteRes {
    conn: u32,
    /// Extension folder on the host -> the local folder with the same files.
    extensions: Vec<(String, PathBuf)>,
}

fn canonical(p: &Path) -> Option<PathBuf> {
    fs::canonicalize(p).ok()
}

#[tauri::command]
pub fn webview_set_html(state: tauri::State<'_, Arc<WebviewState>>, handle: String, html: String, roots: Vec<String>) {
    // Remote roots come as ssh://<label>/<path>.
    let remote_roots = roots
        .iter()
        .filter_map(|r| r.strip_prefix("ssh://"))
        .map(|r| r.find('/').map(|i| r[i..].trim_end_matches('/').to_string()).unwrap_or_default())
        .filter(|r| !r.is_empty())
        .collect();
    let roots = roots.iter().filter(|r| !r.starts_with("ssh://")).filter_map(|r| canonical(Path::new(r))).collect();
    state.docs.lock().unwrap().insert(handle, Doc { html, roots, remote_roots });
}

/// Where the resources of a remote extension host come from (`conn: None` = local host).
#[tauri::command]
pub fn webview_set_remote(state: tauri::State<'_, Arc<WebviewState>>, conn: Option<u32>, extensions: Vec<(String, String)>) {
    *state.remote.lock().unwrap() = conn.map(|conn| RemoteRes { conn, extensions: extensions.into_iter().map(|(r, l)| (r.trim_end_matches('/').to_string(), PathBuf::from(l))).collect() });
}

fn under(path: &str, root: &str) -> Option<String> {
    if path == root {
        return Some(String::new());
    }
    path.strip_prefix(root).and_then(|r| r.strip_prefix('/')).map(str::to_string)
}

/// A resource of a remote extension host: from the local copy of the
/// extension, or over SFTP inside the webview's remote localResourceRoots.
fn remote_resource(app: &AppHandle, state: &WebviewState, decoded: &str) -> Option<Response<Cow<'static, [u8]>>> {
    let (conn, extensions) = {
        let r = state.remote.lock().unwrap();
        let r = r.as_ref()?;
        (r.conn, r.extensions.clone())
    };
    // Windows paths (c:/...) are local files of this PC.
    if decoded.len() > 1 && decoded.as_bytes()[1] == b':' {
        return None;
    }
    let posix = format!("/{}", decoded.trim_start_matches('/'));
    if posix.split('/').any(|seg| seg == ".." || seg == ".") {
        return Some(respond(StatusCode::FORBIDDEN, "text/plain", b"Not allowed".to_vec()));
    }
    for (remote, local) in &extensions {
        if let Some(rel) = under(&posix, remote) {
            let file = canonical(&local.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR)))?;
            if !canonical(local).is_some_and(|l| file.starts_with(l)) || !file.is_file() {
                return Some(respond(StatusCode::FORBIDDEN, "text/plain", b"Not allowed".to_vec()));
            }
            return Some(match fs::read(&file) {
                Ok(bytes) => respond(StatusCode::OK, mime(&file), bytes),
                Err(_) => not_found(),
            });
        }
    }
    let allowed = state.docs.lock().unwrap().values().any(|d| d.remote_roots.iter().any(|r| under(&posix, r).is_some()));
    if !allowed {
        return Some(respond(StatusCode::FORBIDDEN, "text/plain", b"Not allowed".to_vec()));
    }
    let remote = app.state::<Arc<crate::remote::RemoteState>>().inner().clone();
    let bytes = tauri::async_runtime::block_on(async move {
        let c = crate::remote::conn(&remote, conn).await.ok()?;
        c.sftp.read(posix).await.ok()
    });
    Some(match bytes {
        Some(b) => respond(StatusCode::OK, mime(Path::new(decoded)), b),
        None => not_found(),
    })
}

#[tauri::command]
pub fn webview_dispose(state: tauri::State<'_, Arc<WebviewState>>, handle: String) {
    state.docs.lock().unwrap().remove(&handle);
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(b) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn mime(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("js" | "mjs" | "cjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("wasm") => "application/wasm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("mp4") => "video/mp4",
        Some("txt" | "md") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn respond(status: StatusCode, content_type: &str, body: Vec<u8>) -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(status)
        .header("Content-Type", content_type)
        .header("Access-Control-Allow-Origin", "*")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("Cache-Control", "no-cache")
        .body(Cow::Owned(body))
        .unwrap()
}

fn not_found() -> Response<Cow<'static, [u8]>> {
    respond(StatusCode::NOT_FOUND, "text/plain", b"Not found".to_vec())
}

/// `/res/c:/Users/x/file.js` -> `c:\Users\x\file.js` (or `/home/x/file.js`).
fn resource_path(rest: &str) -> PathBuf {
    let decoded = percent_decode(rest);
    if cfg!(windows) {
        PathBuf::from(decoded.replace('/', "\\"))
    } else {
        PathBuf::from(format!("/{decoded}"))
    }
}

pub fn handle(app: &AppHandle, request: &Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let path = request.uri().path();
    let state = app.state::<Arc<WebviewState>>();
    if let Some(handle) = path.strip_prefix("/view/") {
        let docs = state.docs.lock().unwrap();
        return match docs.get(percent_decode(handle).as_str()) {
            Some(d) => respond(StatusCode::OK, "text/html; charset=utf-8", d.html.as_bytes().to_vec()),
            None => not_found(),
        };
    }
    if path == "/__taara/bootstrap.js" {
        return respond(StatusCode::OK, "text/javascript; charset=utf-8", BOOTSTRAP.as_bytes().to_vec());
    }
    if let Some(rest) = path.strip_prefix("/res/") {
        if let Some(r) = remote_resource(app, &state, &percent_decode(rest)) {
            return r;
        }
        let Some(file) = canonical(&resource_path(rest)) else { return not_found() };
        let mut allowed: Vec<PathBuf> = state.docs.lock().unwrap().values().flat_map(|d| d.roots.clone()).collect();
        if let Some(ext) = crate::extensions::root_dir(app).ok().and_then(|p| canonical(&p)) {
            allowed.push(ext);
        }
        if !allowed.iter().any(|root| file.starts_with(root)) || !file.is_file() {
            return respond(StatusCode::FORBIDDEN, "text/plain", b"Not allowed".to_vec());
        }
        return match fs::read(&file) {
            Ok(bytes) => respond(StatusCode::OK, mime(&file), bytes),
            Err(_) => not_found(),
        };
    }
    not_found()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_resource_paths() {
        assert_eq!(percent_decode("c%3A/Users/a%20b/x.js"), "c:/Users/a b/x.js");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
        if cfg!(windows) {
            assert_eq!(resource_path("c%3A/Users/x/index.css"), PathBuf::from(r"c:\Users\x\index.css"));
        }
        assert_eq!(mime(Path::new("a/b.WOFF2")), "font/woff2");
    }
}

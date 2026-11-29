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
}

struct Doc {
    html: String,
    roots: Vec<PathBuf>,
}

fn canonical(p: &Path) -> Option<PathBuf> {
    fs::canonicalize(p).ok()
}

#[tauri::command]
pub fn webview_set_html(state: tauri::State<'_, Arc<WebviewState>>, handle: String, html: String, roots: Vec<String>) {
    let roots = roots.iter().filter_map(|r| canonical(Path::new(r))).collect();
    state.docs.lock().unwrap().insert(handle, Doc { html, roots });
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

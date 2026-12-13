//! A line-based process bridge: start a program, write to its stdin, and get its
//! stdout / stderr as events (the Node.js extension host runs through it).

use crate::lsp::hide_window;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

struct Proc {
    child: Child,
    stdin: Option<ChildStdin>,
    /// Kills everything the process started (e.g. an extension's own tools).
    job: Option<crate::win::Job>,
}

#[derive(Default)]
pub struct ProcState {
    procs: Mutex<HashMap<u32, Proc>>,
    next_id: AtomicU32,
}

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

/// Start a process whose stdout/stderr are forwarded line by line as
/// `proc://line` events.
#[tauri::command]
pub fn proc_start(
    app: AppHandle,
    state: tauri::State<'_, Arc<ProcState>>,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
) -> Result<u32, String> {
    let mut cmd = Command::new(&command);
    cmd.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(env) = env {
        cmd.envs(env);
    }
    if let Some(dir) = cwd.filter(|d| Path::new(d).is_dir()) {
        cmd.current_dir(dir);
    }
    let mut child = hide_window(&mut cmd).spawn().map_err(|e| format!("Cannot start {command}: {e}"))?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let stdin = child.stdin.take();
    let job = crate::win::Job::for_child(&child);
    let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    state.procs.lock().unwrap().insert(id, Proc { child, stdin, job });

    let app_err = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = app_err.emit("proc://line", ProcLine { id, stream: "err", line });
        }
    });
    let state_ref = state.inner().clone();
    std::thread::spawn(move || {
        // Lossy decoding: GDB may print paths in the ANSI code page.
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buf).trim_end_matches(['\r', '\n']).to_string();
                    let _ = app.emit("proc://line", ProcLine { id, stream: "out", line });
                }
            }
        }
        let code = state_ref.procs.lock().unwrap().remove(&id).and_then(|mut p| p.child.wait().ok()).and_then(|s| s.code());
        let _ = app.emit("proc://exit", ProcExit { id, code });
    });
    Ok(id)
}

#[tauri::command]
pub fn proc_write(state: tauri::State<'_, Arc<ProcState>>, id: u32, text: String) -> Result<(), String> {
    let mut procs = state.procs.lock().unwrap();
    let p = procs.get_mut(&id).ok_or("Process is not running")?;
    let stdin = p.stdin.as_mut().ok_or("Process has no input")?;
    stdin.write_all(text.as_bytes()).and_then(|_| stdin.flush()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn proc_kill(state: tauri::State<'_, Arc<ProcState>>, id: u32) {
    if let Some(mut p) = state.procs.lock().unwrap().remove(&id) {
        if let Some(job) = &p.job {
            job.terminate();
        }
        let _ = p.child.kill();
        let _ = p.child.wait();
    }
}

pub fn kill_all(state: &ProcState) {
    for (_, mut p) in state.procs.lock().unwrap().drain() {
        if let Some(job) = &p.job {
            job.terminate();
        }
        let _ = p.child.kill();
    }
}

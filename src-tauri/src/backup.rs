//! Hot exit: copies of unsaved editor content (dirty files and untitled tabs) in
//! `%LOCALAPPDATA%/<identifier>/backups/<id>.json`, so they survive quitting without
//! saving, crashes and power loss. The frontend owns the JSON format; Rust only stores it.

use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

fn backup_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("backups");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Ids come from the frontend: keep them to plain file names.
fn check_id(id: &str) -> Result<(), String> {
    if !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        Ok(())
    } else {
        Err(format!("Invalid backup id: {id}"))
    }
}

fn write_backup(dir: PathBuf, id: &str, data: &str) -> Result<(), String> {
    let target = dir.join(format!("{id}.json"));
    let tmp = dir.join(format!("{id}.json.tmp"));
    // Temp file + rename: a crash in the middle of a write never leaves a torn backup.
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

fn read_backups(dir: PathBuf) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|p| fs::read_to_string(p).ok())
        .collect()
}

#[tauri::command]
pub async fn backup_write(app: AppHandle, id: String, data: String) -> Result<(), String> {
    check_id(&id)?;
    let dir = backup_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || write_backup(dir, &id, &data))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn backup_delete(app: AppHandle, id: String) -> Result<(), String> {
    check_id(&id)?;
    match fs::remove_file(backup_dir(&app)?.join(format!("{id}.json"))) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// The content of every backup (JSON strings, in no particular order).
#[tauri::command]
pub async fn backup_list(app: AppHandle) -> Result<Vec<String>, String> {
    let dir = backup_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || read_backups(dir))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_plain_file_names() {
        assert!(check_id("b-1a2b3c").is_ok());
        assert!(check_id("").is_err());
        assert!(check_id("../settings").is_err());
        assert!(check_id("a/b").is_err());
        assert!(check_id(&"x".repeat(65)).is_err());
    }

    #[test]
    fn write_then_read() {
        let dir = std::env::temp_dir().join(format!("taara-backup-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        write_backup(dir.clone(), "a", "{\"x\":1}").unwrap();
        write_backup(dir.clone(), "a", "{\"x\":2}").unwrap();
        fs::write(dir.join("ignored.txt"), "no").unwrap();
        assert_eq!(read_backups(dir.clone()), vec!["{\"x\":2}".to_string()]);
        fs::remove_dir_all(dir).unwrap();
    }
}

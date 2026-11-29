//! `vscode.SecretStorage` for extensions: values are encrypted with DPAPI
//! (readable only by this Windows user) and kept in `secrets.json` under the
//! app's local data folder, keyed by extension id.

use serde_json::{Map, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

static LOCK: Mutex<()> = Mutex::new(());

fn file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("secrets.json"))
}

fn load(path: &PathBuf) -> Map<String, Value> {
    fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(path: &PathBuf, map: &Map<String, Value>) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string(map).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn key(extension: &str, key: &str) -> String {
    format!("{extension}\u{1}{key}")
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    (0..s.len()).step_by(2).map(|i| s.get(i..i + 2).and_then(|p| u8::from_str_radix(p, 16).ok())).collect()
}

#[tauri::command]
pub fn secret_get(app: AppHandle, extension: String, name: String) -> Result<Option<String>, String> {
    let _g = LOCK.lock().unwrap();
    let map = load(&file(&app)?);
    let Some(enc) = map.get(&key(&extension, &name)).and_then(Value::as_str).and_then(unhex) else {
        return Ok(None);
    };
    let plain = crate::win::unprotect(&enc)?;
    Ok(Some(String::from_utf8(plain).map_err(|e| e.to_string())?))
}

#[tauri::command]
pub fn secret_set(app: AppHandle, extension: String, name: String, value: String) -> Result<(), String> {
    let _g = LOCK.lock().unwrap();
    let path = file(&app)?;
    let mut map = load(&path);
    map.insert(key(&extension, &name), Value::String(hex(&crate::win::protect(value.as_bytes())?)));
    save(&path, &map)
}

#[tauri::command]
pub fn secret_delete(app: AppHandle, extension: String, name: String) -> Result<(), String> {
    let _g = LOCK.lock().unwrap();
    let path = file(&app)?;
    let mut map = load(&path);
    if map.remove(&key(&extension, &name)).is_some() {
        save(&path, &map)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn hex_round_trip() {
        let b = [0u8, 1, 0xab, 0xff];
        assert_eq!(super::unhex(&super::hex(&b)).unwrap(), b);
        assert!(super::unhex("zz").is_none());
    }
}

//! File-system commands used by the editor (open/save files, explorer tree).

use encoding_rs::{Encoding, UTF_16BE, UTF_16LE, UTF_8, WINDOWS_1252};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

/// Refuse to open files larger than this in the editor.
const MAX_FILE_SIZE: u64 = 64 * 1024 * 1024;

#[derive(Serialize)]
pub struct TextFile {
    pub content: String,
    /// "utf-8", "utf-8-bom", "utf-16le", "utf-16be", or a WHATWG label such as
    /// "windows-1252", "shift_jis", "gbk" (when detected or chosen with Reopen with Encoding).
    pub encoding: String,
}

#[derive(Serialize)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

/// Strip the `\\?\` prefix that `canonicalize` adds on Windows.
pub fn display_path(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    s.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(s)
}

pub(crate) fn decode(bytes: &[u8]) -> Result<TextFile, String> {
    if let Some((enc, bom_len)) = Encoding::for_bom(bytes) {
        let (text, _) = enc.decode_without_bom_handling(&bytes[bom_len..]);
        let name = if enc == UTF_8 {
            "utf-8-bom"
        } else if enc == UTF_16LE {
            "utf-16le"
        } else {
            "utf-16be"
        };
        return Ok(TextFile { content: text.into_owned(), encoding: name.into() });
    }
    let head = &bytes[..bytes.len().min(8192)];
    if head.contains(&0) {
        return Err("File appears to be binary and cannot be opened as text".into());
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => Ok(TextFile { content: s.to_string(), encoding: "utf-8".into() }),
        Err(_) => {
            let (text, _, _) = WINDOWS_1252.decode(bytes);
            Ok(TextFile { content: text.into_owned(), encoding: "windows-1252".into() })
        }
    }
}

/// Decode with an encoding the user picked (Reopen with Encoding) instead of detecting it.
/// A matching BOM is skipped; bytes that aren't valid become U+FFFD.
pub(crate) fn decode_as(bytes: &[u8], encoding: &str) -> Result<TextFile, String> {
    let (enc, name) = match encoding {
        "utf-8" | "utf-8-bom" => (UTF_8, encoding),
        "utf-16le" => (UTF_16LE, encoding),
        "utf-16be" => (UTF_16BE, encoding),
        other => (Encoding::for_label(other.as_bytes()).ok_or_else(|| format!("Unknown encoding: {other}"))?, other),
    };
    let body = match Encoding::for_bom(bytes) {
        Some((bom_enc, len)) if bom_enc == enc => &bytes[len..],
        _ => bytes,
    };
    let (text, _) = enc.decode_without_bom_handling(body);
    Ok(TextFile { content: text.into_owned(), encoding: name.into() })
}

/// Encode for saving. Fails instead of writing something else when a character has no
/// representation in the encoding (encoding_rs would write it as an HTML entity like `&#7899;`).
pub(crate) fn encode(content: &str, encoding: &str) -> Result<Vec<u8>, String> {
    Ok(match encoding {
        "utf-8" => content.as_bytes().to_vec(),
        "utf-8-bom" => {
            let mut v = vec![0xEF, 0xBB, 0xBF];
            v.extend_from_slice(content.as_bytes());
            v
        }
        "utf-16le" | "utf-16be" => {
            let le = encoding == "utf-16le";
            let mut v: Vec<u8> = if le { vec![0xFF, 0xFE] } else { vec![0xFE, 0xFF] };
            for unit in content.encode_utf16() {
                v.extend_from_slice(&if le { unit.to_le_bytes() } else { unit.to_be_bytes() });
            }
            v
        }
        other => {
            let enc = Encoding::for_label(other.as_bytes()).ok_or_else(|| format!("Unknown encoding: {other}"))?;
            let (bytes, _, unmappable) = enc.encode(content);
            if unmappable {
                let bad = content.chars().find(|c| enc.encode(c.encode_utf8(&mut [0; 4])).2).unwrap_or('?');
                return Err(format!("'{bad}' (U+{:04X}) can't be saved in {}. Save with another encoding, for example UTF-8.", bad as u32, enc.name()));
            }
            bytes.into_owned()
        }
    })
}

#[tauri::command]
pub fn read_text_file(path: String, encoding: Option<String>) -> Result<TextFile, String> {
    let meta = fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_FILE_SIZE {
        return Err(format!("File is too large ({} MB)", meta.len() / 1024 / 1024));
    }
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    match encoding {
        Some(enc) => decode_as(&bytes, &enc),
        None => decode(&bytes),
    }
}

#[tauri::command]
pub fn write_text_file(path: String, content: String, encoding: Option<String>) -> Result<(), String> {
    let bytes = encode(&content, encoding.as_deref().unwrap_or("utf-8"))?;
    // Write to a temp file first so a failed save never truncates the original.
    let target = PathBuf::from(&path);
    let mut tmp_name = target.file_name().ok_or("Invalid file path")?.to_os_string();
    tmp_name.push(".taara-tmp");
    let tmp = target.with_file_name(tmp_name);
    fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        // Fall back to a direct write (e.g. rename blocked by another process).
        fs::write(&target, &bytes).map_err(|e2| format!("{e2} (rename failed: {e})"))?;
    }
    Ok(())
}

/// Show a file (selected) or folder in Windows File Explorer.
#[tauri::command]
pub fn reveal_in_file_explorer(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.is_absolute() || !p.exists() || path.contains('"') {
        return Err(format!("{path} does not exist"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // raw_arg: explorer wants exactly /select,"<path>" (Rust's quoting would wrap the switch too).
        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{path}\""))
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let dir = if p.is_dir() { p } else { p.parent().unwrap_or(p) };
        std::process::Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" })
            .arg(dir)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn read_dir(path: String) -> Result<Vec<DirEntry>, String> {
    let mut entries: Vec<DirEntry> = fs::read_dir(&path)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if name == ".git" {
                return None;
            }
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            Some(DirEntry { path: display_path(&e.path()), name, is_dir })
        })
        .collect();
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

#[tauri::command]
pub fn create_file(path: String) -> Result<(), String> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_dir(path: String) -> Result<(), String> {
    fs::create_dir_all(&path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_path(from: String, to: String) -> Result<(), String> {
    if Path::new(&to).exists() {
        return Err(format!("'{to}' already exists"));
    }
    fs::rename(&from, &to).map_err(|e| e.to_string())
}

/// All files under `root` (respecting .gitignore), for Quick Open.
#[tauri::command]
pub async fn list_files(root: String, max: Option<usize>) -> Result<Vec<String>, String> {
    let max = max.unwrap_or(20_000);
    tauri::async_runtime::spawn_blocking(move || {
        ignore::WalkBuilder::new(&root)
            .require_git(false)
            .build()
            .filter_map(Result::ok)
            .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
            .take(max)
            .map(|e| display_path(e.path()))
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// Modification time (ms since the epoch) and size of each file, or null if
/// it can't be read. Used to notice files changed outside Taara.
#[tauri::command]
pub fn stat_files(paths: Vec<String>) -> Vec<Option<(f64, u64)>> {
    paths
        .iter()
        .map(|p| {
            let m = fs::metadata(p).ok()?;
            let mtime = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs_f64() * 1000.0;
            Some((mtime, m.len()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_encodings() {
        for enc in ["utf-8", "utf-8-bom", "utf-16le", "utf-16be"] {
            let bytes = encode("héllo\r\nworld", enc).unwrap();
            let file = decode(&bytes).unwrap();
            assert_eq!(file.content, "héllo\r\nworld");
            assert_eq!(file.encoding, enc);
        }
        let latin = decode(&[0x63, 0x61, 0x66, 0xE9]).unwrap();
        assert_eq!(latin.content, "café");
        assert_eq!(latin.encoding, "windows-1252");
        assert_eq!(encode("café", "windows-1252").unwrap(), vec![0x63, 0x61, 0x66, 0xE9]);
    }

    #[test]
    fn unmappable_characters_are_an_error() {
        let err = encode("Xin chào thế giới", "windows-1252").unwrap_err();
        assert!(err.contains("U+1EBF"), "{err}");
        assert!(encode("x", "no-such-encoding").is_err());
    }

    #[test]
    fn reopen_with_encoding() {
        // "日本" in Shift_JIS.
        let sjis = [0x93, 0xFA, 0x96, 0x7B];
        assert_eq!(decode_as(&sjis, "shift_jis").unwrap().content, "日本");
        assert_eq!(encode("日本", "shift_jis").unwrap(), sjis);
        // Cyrillic in windows-1251 (auto-detection would say windows-1252).
        let cyr = [0xCF, 0xF0, 0xE8, 0xE2, 0xE5, 0xF2];
        assert_eq!(decode_as(&cyr, "windows-1251").unwrap().content, "Привет");
        // A BOM of the chosen encoding is skipped, not shown.
        let bom = [0xEF, 0xBB, 0xBF, b'a'];
        assert_eq!(decode_as(&bom, "utf-8").unwrap().content, "a");
        let le = encode("hi", "utf-16le").unwrap();
        assert_eq!(decode_as(&le, "utf-16le").unwrap().content, "hi");
    }

    #[test]
    fn rejects_binary() {
        assert!(decode(&[0x7F, 0x45, 0x4C, 0x46, 0x00, 0x01]).is_err());
    }
}

//! Windows Explorer integration: "Edit with Taara Editor" on files, "Open with Taara Editor"
//! on folders and folder backgrounds, and Taara in the "Open with" list of every file.
//!
//! Everything lives under HKCU\Software\Classes (no administrator rights) and is named after
//! the app identifier, so the UI-test build (com.taaramcu.editor.test) never touches the
//! entries of an installed Taara. The uninstaller removes them (windows/hooks.nsh).

use serde::Serialize;
use tauri::AppHandle;

#[derive(Serialize, Default)]
pub struct ShellStatus {
    /// The entries exist.
    pub registered: bool,
    /// They start this executable (false after the app moved, or for another copy).
    pub current: bool,
}

struct Names {
    /// Key name of the verbs: the app identifier.
    verb: String,
    /// ProgID listed in "Open with".
    prog_id: String,
    product: String,
    exe: String,
}

fn names(app: &AppHandle) -> Result<Names, String> {
    let config = app.config();
    let id = config.identifier.clone();
    let product = config.product_name.clone().unwrap_or_else(|| "Taara Editor".into());
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = crate::fs_cmds::display_path(&exe);
    Ok(Names { prog_id: format!("{id}.file"), verb: id, product, exe })
}

const FILES: &str = r"Software\Classes\*\shell";
const FOLDERS: &str = r"Software\Classes\Directory\shell";
const BACKGROUND: &str = r"Software\Classes\Directory\Background\shell";
const OPEN_WITH: &str = r"Software\Classes\*\OpenWithProgids";

fn command_line(exe: &str, arg: &str) -> String {
    format!("\"{exe}\" \"{arg}\"")
}

#[cfg(windows)]
mod reg {
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, RegDeleteTreeW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Set a string value (`name` None = the key's default value), creating the key.
    pub fn set(key: &str, name: Option<&str>, value: &str) -> Result<(), String> {
        let k = wide(key);
        let n = name.map(wide);
        let v = wide(value);
        let r = unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, k.as_ptr(), n.as_ref().map_or(std::ptr::null(), |n| n.as_ptr()), REG_SZ, v.as_ptr().cast(), (v.len() * 2) as u32) };
        if r == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(format!("Could not write the registry key {key} (error {r})."))
        }
    }

    pub fn get(key: &str, name: Option<&str>) -> Option<String> {
        let k = wide(key);
        let n = name.map(wide);
        let mut buf = vec![0u16; 2048];
        let mut len = (buf.len() * 2) as u32;
        let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, k.as_ptr(), n.as_ref().map_or(std::ptr::null(), |n| n.as_ptr()), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut len) };
        if r != ERROR_SUCCESS {
            return None;
        }
        let chars = (len as usize / 2).saturating_sub(1);
        Some(String::from_utf16_lossy(&buf[..chars]))
    }

    pub fn delete_tree(key: &str) -> Result<(), String> {
        let k = wide(key);
        let r = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, k.as_ptr()) };
        if r == ERROR_SUCCESS || r == ERROR_FILE_NOT_FOUND {
            // RegDeleteTreeW empties the key; remove the key itself too.
            let _ = unsafe { windows_sys::Win32::System::Registry::RegDeleteKeyW(HKEY_CURRENT_USER, k.as_ptr()) };
            Ok(())
        } else {
            Err(format!("Could not remove the registry key {key} (error {r})."))
        }
    }

    pub fn delete_value(key: &str, name: &str) {
        let k = wide(key);
        let n = wide(name);
        unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, k.as_ptr(), n.as_ptr()) };
    }

    /// Tell Explorer that associations changed (refreshes "Open with").
    pub fn notify() {
        use windows_sys::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, std::ptr::null(), std::ptr::null()) };
    }
}

#[cfg(windows)]
fn status(n: &Names) -> ShellStatus {
    let cmd = reg::get(&format!(r"{FILES}\{}\command", n.verb), None);
    ShellStatus { registered: cmd.is_some(), current: cmd.as_deref() == Some(command_line(&n.exe, "%1").as_str()) }
}

#[cfg(windows)]
fn register(n: &Names) -> Result<(), String> {
    let icon = format!("\"{}\",0", n.exe);
    let verbs = [
        (FILES, format!("Edit with {}", n.product), "%1"),
        (FOLDERS, format!("Open with {}", n.product), "%V"),
        (BACKGROUND, format!("Open {} Here", n.product), "%V"),
    ];
    for (base, label, arg) in &verbs {
        let key = format!(r"{base}\{}", n.verb);
        reg::set(&key, None, label)?;
        reg::set(&key, Some("Icon"), &icon)?;
        reg::set(&format!(r"{key}\command"), None, &command_line(&n.exe, arg))?;
    }
    // "Open with" on any file.
    let prog = format!(r"Software\Classes\{}", n.prog_id);
    reg::set(&prog, None, &format!("{} file", n.product))?;
    reg::set(&format!(r"{prog}\Application"), Some("ApplicationName"), &n.product)?;
    reg::set(&format!(r"{prog}\Application"), Some("ApplicationIcon"), &icon)?;
    reg::set(&format!(r"{prog}\DefaultIcon"), None, &icon)?;
    reg::set(&format!(r"{prog}\shell\open\command"), None, &command_line(&n.exe, "%1"))?;
    reg::set(OPEN_WITH, Some(&n.prog_id), "")?;
    reg::notify();
    Ok(())
}

#[cfg(windows)]
fn unregister(n: &Names) -> Result<(), String> {
    for base in [FILES, FOLDERS, BACKGROUND] {
        reg::delete_tree(&format!(r"{base}\{}", n.verb))?;
    }
    reg::delete_value(OPEN_WITH, &n.prog_id);
    reg::delete_tree(&format!(r"Software\Classes\{}", n.prog_id))?;
    reg::notify();
    Ok(())
}

/// Whether the Explorer entries exist and start this executable.
#[tauri::command]
pub fn shell_integration_status(app: AppHandle) -> Result<ShellStatus, String> {
    #[cfg(windows)]
    {
        Ok(status(&names(&app)?))
    }
    #[cfg(not(windows))]
    {
        let _ = names(&app)?;
        Ok(ShellStatus::default())
    }
}

/// Add (or update, when the app moved) or remove the Explorer entries.
#[tauri::command]
pub fn shell_integration_set(app: AppHandle, enable: bool) -> Result<ShellStatus, String> {
    #[cfg(windows)]
    {
        let n = names(&app)?;
        let now = status(&n);
        if enable && !now.current {
            register(&n)?;
        } else if !enable && now.registered {
            unregister(&n)?;
        }
        Ok(status(&n))
    }
    #[cfg(not(windows))]
    {
        let _ = (names(&app)?, enable);
        Ok(ShellStatus::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_the_command_line() {
        assert_eq!(command_line(r"C:\Program Files\Taara\taara-editor.exe", "%1"), r#""C:\Program Files\Taara\taara-editor.exe" "%1""#);
    }

    #[cfg(windows)]
    #[test]
    fn registry_round_trip() {
        // A throwaway key, never the app's own entries.
        let key = r"Software\TaaraEditorUnitTest";
        reg::set(&format!(r"{key}\sub"), None, "hello").unwrap();
        reg::set(&format!(r"{key}\sub"), Some("Name"), "world").unwrap();
        assert_eq!(reg::get(&format!(r"{key}\sub"), None).as_deref(), Some("hello"));
        assert_eq!(reg::get(&format!(r"{key}\sub"), Some("Name")).as_deref(), Some("world"));
        reg::delete_tree(key).unwrap();
        assert_eq!(reg::get(&format!(r"{key}\sub"), None), None);
    }
}

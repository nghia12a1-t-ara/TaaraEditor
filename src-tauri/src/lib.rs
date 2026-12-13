mod backup;
mod debug;
mod extensions;
mod exthost;
mod fs_cmds;
mod git;
mod index;
mod lsp;
mod marketplace;
mod pty;
mod copilot;
mod remote;
mod remote_host;
mod search;
mod serial;
mod secrets;
mod settings;
mod symbols;
mod tasks;
mod webview;
mod win;

/// File and folder arguments (not flags) as absolute paths; relative ones are resolved
/// against `cwd` (the second instance's working folder) or the current folder.
fn paths_from_args(args: impl Iterator<Item = String>, cwd: Option<&str>) -> Vec<String> {
    args.filter(|a| !a.starts_with('-'))
        .filter_map(|a| match cwd {
            Some(dir) => std::fs::canonicalize(std::path::Path::new(dir).join(&a)).ok(),
            None => std::fs::canonicalize(&a).ok(),
        })
        .map(|p| fs_cmds::display_path(&p))
        .collect()
}

/// Paths passed on the command line (e.g. "Open with Taara Editor").
#[tauri::command]
fn get_startup_paths() -> Vec<String> {
    paths_from_args(std::env::args().skip(1), None)
}

/// Stop clangd, terminals, debug servers and serial ports (before the updater replaces the
/// executable, so no child process keeps files of the install folder busy).
#[tauri::command]
fn stop_child_processes(app: tauri::AppHandle) {
    use tauri::Manager;
    lsp::stop_all(&app.state::<std::sync::Arc<lsp::LspState>>());
    pty::kill_all(&app.state::<std::sync::Arc<pty::PtyState>>());
    debug::kill_all(&app.state::<std::sync::Arc<debug::ProcState>>());
    serial::close_all(&app.state::<std::sync::Arc<serial::SerialState>>());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Must be the first plugin: a second launch ("Open with", double-click on a file)
        // hands its paths to the running window instead of opening another one.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            use tauri::{Emitter, Manager};
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
            let paths = paths_from_args(argv.into_iter().skip(1), Some(&cwd));
            if !paths.is_empty() {
                let _ = app.emit("open-paths", paths);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(std::sync::Arc::new(index::IndexState::default()))
        .manage(std::sync::Arc::new(lsp::LspState::default()))
        .manage(std::sync::Arc::new(pty::PtyState::default()))
        .manage(std::sync::Arc::new(serial::SerialState::default()))
        .manage(std::sync::Arc::new(remote::RemoteState::default()))
        .manage(std::sync::Arc::new(debug::ProcState::default()))
        .manage(std::sync::Arc::new(webview::WebviewState::default()))
        // Extension webviews: their own origin (http://taara-webview.localhost on Windows).
        .register_asynchronous_uri_scheme_protocol("taara-webview", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            std::thread::spawn(move || responder.respond(webview::handle(&app, &request)));
        })
        .invoke_handler(tauri::generate_handler![
            get_startup_paths,
            stop_child_processes,
            fs_cmds::read_text_file,
            fs_cmds::write_text_file,
            fs_cmds::read_dir,
            fs_cmds::create_file,
            fs_cmds::create_dir,
            fs_cmds::rename_path,
            fs_cmds::list_files,
            fs_cmds::stat_files,
            fs_cmds::reveal_in_file_explorer,
            search::search_in_files,
            search::replace_in_files,
            index::index_folder,
            index::index_update_file,
            index::index_find_definitions,
            index::index_workspace_symbols,
            index::index_find_files,
            index::extract_symbols,
            lsp::lsp_start,
            lsp::lsp_send,
            lsp::lsp_stop,
            lsp::clangd_find,
            lsp::clangd_install,
            lsp::cpp_project_config,
            pty::pty_shells,
            pty::pty_spawn,
            pty::pty_spawn_task,
            tasks::task_config,
            tasks::task_find_artifact,
            tasks::task_init_config,
            tasks::toolchain_info,
            git::git_status,
            git::git_run,
            git::git_show,
            debug::proc_start,
            debug::proc_write,
            debug::proc_kill,
            debug::debug_tools,
            remote::ssh_hosts,
            remote::ssh_connect,
            remote::ssh_disconnect,
            remote::ssh_read_dir,
            remote::ssh_read_file,
            remote::ssh_write_file,
            remote::ssh_create_file,
            remote::ssh_create_dir,
            remote::ssh_rename,
            remote::ssh_exec,
            remote::ssh_shell_open,
            remote::ssh_shell_write,
            remote::ssh_shell_resize,
            remote::ssh_shell_close,
            remote_host::ssh_host_prepare,
            copilot::copilot_find,
            copilot::copilot_install,
            remote_host::ssh_proc_start,
            remote_host::ssh_proc_write,
            remote_host::ssh_proc_kill,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            serial::serial_ports,
            serial::serial_open,
            serial::serial_write,
            serial::serial_set_signals,
            serial::serial_close,
            backup::backup_write,
            backup::backup_delete,
            backup::backup_list,
            settings::load_settings,
            settings::save_settings,
            exthost::node_find,
            exthost::node_install,
            exthost::exthost_paths,
            exthost::open_external,
            webview::webview_set_html,
            webview::webview_dispose,
            webview::webview_set_remote,
            secrets::secret_get,
            secrets::secret_set,
            secrets::secret_delete,
            extensions::list_extensions,
            extensions::install_vsix,
            extensions::uninstall_extension,
            extensions::extensions_dir,
            marketplace::marketplace_search,
            marketplace::marketplace_manifest,
            marketplace::marketplace_install,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Taara Editor")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                stop_child_processes(app.clone());
            }
        });
}

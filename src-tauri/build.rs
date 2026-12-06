fn main() {
    // tauri-build embeds icons/icon.ico (exe resource) and the window icon, but only reruns
    // when tauri.conf.json changes: watch the icons too, or a new icon needs a clean build.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}

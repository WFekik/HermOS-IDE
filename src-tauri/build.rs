fn main() {
    // Ensure the standalone directory exists with at least a placeholder file
    // so tauri-build's bundle.resources glob does not fail when running
    // `cargo check` or `cargo build` in a clean checkout before Next.js is built.
    let standalone_dir = std::path::Path::new("../.next-build/standalone");
    if !standalone_dir.exists() {
        let _ = std::fs::create_dir_all(standalone_dir);
    }
    let placeholder = standalone_dir.join(".gitkeep");
    if !placeholder.exists() {
        let _ = std::fs::write(&placeholder, "");
    }

    // Declare every custom command in the ACL app manifest. Without this,
    // tauri-build generates an empty manifest and remote-origin pages (the
    // shell is served from the local Next.js server) are denied all custom
    // commands — masked for years by plugin-command fallbacks. Must stay in
    // sync with generate_handler! in lib.rs.
    let app_manifest = tauri_build::AppManifest::new().commands(&[
        "pick_folder",
        "reveal_in_file_manager",
        "open_external_url",
        "is_msix_package",
        "get_install_channel",
        "check_msstore_update",
        "start_msstore_update",
        "get_backend_url",
        "get_instance_token",
        "stop_node_sidecar",
        "check_install_locks",
        "browser_native_capabilities",
        "browser_webview_create",
        "browser_webview_set_bounds",
        "browser_webview_navigate",
        "browser_webview_focus",
        "browser_webview_close",
        "computer_get_capabilities",
        "computer_get_session",
        "computer_start_session",
        "computer_pause_session",
        "computer_stop_session",
        "computer_list_windows",
        "computer_capture_frame",
        "computer_execute_action",
        "computer_open_floating_bar",
        "computer_resize_floating_bar",
        "computer_restore_main",
        "computer_send_mini_prompt",
    ]);

    // Retry on transient file-lock errors (Windows Defender).
    let max_attempts = 5;
    for attempt in 1..=max_attempts {
        let manifest = app_manifest.clone();
        let result = std::panic::catch_unwind(move || {
            tauri_build::try_build(
                tauri_build::Attributes::default().app_manifest(manifest),
            )
        });
        match result {
            Ok(Ok(())) => return,
            Ok(Err(error)) if attempt < max_attempts => {
                let delay_secs = attempt as u64 * 5;
                eprintln!(
                    "tauri_build failed (likely os error 32 — attempt {}/{}): {error:#}. Retrying in {}s...",
                    attempt, max_attempts, delay_secs
                );
                std::thread::sleep(std::time::Duration::from_secs(delay_secs));
            }
            Ok(Err(error)) => {
                eprintln!("{error:#}");
                std::process::exit(1);
            }
            Err(_) if attempt < max_attempts => {
                let delay_secs = attempt as u64 * 5;
                eprintln!(
                    "tauri_build panicked (likely os error 32 — attempt {}/{}). Retrying in {}s...",
                    attempt, max_attempts, delay_secs
                );
                std::thread::sleep(std::time::Duration::from_secs(delay_secs));
            }
            Err(p) => std::panic::resume_unwind(p),
        }
    }
}

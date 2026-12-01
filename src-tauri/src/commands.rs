use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Place non-updater helper subprocesses into their own Unix process group so
/// child trees can be terminated cleanly without signaling or leaking orphans.
#[cfg(unix)]
pub(crate) fn configure_isolated_process_group(cmd: &mut Command) {
  use std::os::unix::process::CommandExt;
  cmd.process_group(0);
}

#[cfg(not(unix))]
pub(crate) fn configure_isolated_process_group(_cmd: &mut Command) {}

/// Terminate a helper process and its entire process tree (Unix process group
/// `-pid`, or Windows `taskkill /T /F`), then reap boundedly.
pub(crate) fn terminate_process_tree(child: &mut Child) {
  if matches!(child.try_wait(), Ok(Some(_))) {
    let _ = child.wait();
    return;
  }

  let pid = child.id();

  #[cfg(target_os = "windows")]
  {
    use std::os::windows::process::CommandExt;
    let mut tk = Command::new("taskkill");
    tk.args(["/PID", &pid.to_string(), "/T", "/F"]);
    tk.creation_flags(CREATE_NO_WINDOW);
    let _ = tk.stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .status();
  }

  #[cfg(unix)]
  {
    let pgid_arg = format!("-{}", pid);
    let _ = Command::new("kill")
      .args(["-TERM", &pgid_arg])
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .status();
  }

  let deadline = Instant::now() + Duration::from_millis(400);
  while Instant::now() < deadline {
    match child.try_wait() {
      Ok(Some(_)) => return,
      Ok(None) => std::thread::sleep(Duration::from_millis(25)),
      Err(_) => break,
    }
  }

  #[cfg(unix)]
  {
    let pgid_arg = format!("-{}", pid);
    let _ = Command::new("kill")
      .args(["-KILL", &pgid_arg])
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .status();
  }

  let _ = child.kill();
  for _ in 0..20 {
    match child.try_wait() {
      Ok(Some(_)) | Err(_) => {
        let _ = child.wait();
        return;
      }
      Ok(None) => std::thread::sleep(Duration::from_millis(15)),
    }
  }
}

/// RAII guard for non-updater helper subprocesses ensuring Unix process groups
/// and child trees are terminated and reaped if dropped early or timed out.
pub(crate) struct HelperProcessGuard {
  child: Option<Child>,
}

impl HelperProcessGuard {
  pub(crate) fn spawn(mut cmd: Command) -> std::io::Result<Self> {
    configure_isolated_process_group(&mut cmd);
    let child = cmd.spawn()?;
    Ok(Self { child: Some(child) })
  }

  /// Wait up to `timeout` (or indefinitely when `None`). Returns `Ok(Some(status))`
  /// on exit, or `Ok(None)` after terminating the child tree on timeout.
  pub(crate) fn wait_bounded(&mut self, timeout: Option<Duration>) -> std::io::Result<Option<std::process::ExitStatus>> {
    let Some(child) = self.child.as_mut() else {
      return Ok(None);
    };

    match timeout {
      None => {
        let status = child.wait()?;
        self.child = None;
        Ok(Some(status))
      }
      Some(limit) => {
        let start = Instant::now();
        loop {
          match child.try_wait()? {
            Some(status) => {
              self.child = None;
              return Ok(Some(status));
            }
            None => {
              if start.elapsed() >= limit {
                if let Some(mut timed_out) = self.child.take() {
                  terminate_process_tree(&mut timed_out);
                }
                return Ok(None);
              }
              std::thread::sleep(Duration::from_millis(50));
            }
          }
        }
      }
    }
  }
}

impl Drop for HelperProcessGuard {
  fn drop(&mut self) {
    if let Some(mut child) = self.child.take() {
      terminate_process_tree(&mut child);
    }
  }
}

/// Spawn a detached GUI helper (e.g. file manager) in an isolated process group
/// and reap it asynchronously so no zombie process accumulates.
fn spawn_detached_helper(mut cmd: Command) -> Result<(), String> {
  configure_isolated_process_group(&mut cmd);
  cmd.stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());

  let mut child = cmd
    .spawn()
    .map_err(|e| format!("Failed to launch helper process: {}", e))?;

  std::thread::spawn(move || {
    let _ = child.wait();
  });
  Ok(())
}

/// Build the `(program, args)` specification for revealing a path on each OS.
/// Pure helper so argument logic is verified across platforms in unit tests.
fn build_reveal_command_spec(
  target: &Path,
  is_dir: bool,
  target_os: &str,
) -> Result<(&'static str, Vec<String>), String> {
  let path_str = target.to_string_lossy().into_owned();
  if path_str.is_empty()
    || path_str.chars().any(|c| c == '\0' || c == '\r' || c == '\n' || c == '"')
  {
    return Err("Path contains unsupported control or quote characters".to_string());
  }

  match target_os {
    "windows" => {
      let win_path = path_str.replace('/', "\\");
      if is_dir {
        Ok(("explorer.exe", vec![win_path]))
      } else {
        Ok(("explorer.exe", vec!["/select,".to_string(), win_path]))
      }
    }
    "macos" => Ok(("open", vec!["-R".to_string(), path_str])),
    "linux" => {
      let dir_target = if is_dir {
        target
      } else {
        target.parent().unwrap_or(target)
      };
      Ok(("xdg-open", vec![dir_target.to_string_lossy().into_owned()]))
    }
    other => Err(format!("Reveal in file manager is unsupported on OS: {}", other)),
  }
}

fn current_reveal_os() -> &'static str {
  #[cfg(target_os = "windows")]
  {
    "windows"
  }
  #[cfg(target_os = "macos")]
  {
    "macos"
  }
  #[cfg(all(unix, not(target_os = "macos")))]
  {
    "linux"
  }
  #[cfg(not(any(target_os = "windows", unix)))]
  {
    std::env::consts::OS
  }
}

fn resolve_existing_reveal_path(raw: &str) -> Result<(PathBuf, bool), String> {
  let trimmed = raw.trim();
  if trimmed.is_empty() {
    return Err("Path must not be empty".to_string());
  }

  let candidate = Path::new(trimmed);
  if !candidate.exists() {
    return Err(format!("Path does not exist: {}", trimmed));
  }

  let resolved = std::fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
  let clean = crate::server::strip_verbatim_prefix(&resolved);
  let is_dir = clean.is_dir();
  Ok((clean, is_dir))
}

/// Tauri command: Open a native folder picker and return the selected path.
#[tauri::command]
pub fn pick_folder(app: tauri::AppHandle) -> Result<String, String> {
  use tauri_plugin_dialog::DialogExt;

  let path = app
    .dialog()
    .file()
    .set_title("Select folder to open as workspace")
    .blocking_pick_folder();

  match path {
    Some(p) => Ok(p.to_string()),
    None => Err("No folder selected".to_string()),
  }
}

/// Tauri command: Reveal a file or folder in the native OS file manager
/// (Explorer on Windows, Finder on macOS, xdg-open parent directory on Linux).
#[tauri::command]
pub fn reveal_in_file_manager(path: String) -> Result<(), String> {
  let (clean_path, is_dir) = resolve_existing_reveal_path(&path)?;
  let (program, args) = build_reveal_command_spec(&clean_path, is_dir, current_reveal_os())?;

  let mut cmd = Command::new(program);
  #[cfg(target_os = "windows")]
  {
    use std::os::windows::process::CommandExt;
    if args.len() == 2 && args[0] == "/select," {
      cmd.raw_arg(format!("/select,\"{}\"", args[1]));
    } else {
      cmd.args(&args);
    }
  }
  #[cfg(not(target_os = "windows"))]
  {
    cmd.args(&args);
  }

  spawn_detached_helper(cmd)
}

const ALLOWLISTED_MSSTORE_PDP_URI: &str = "ms-windows-store://pdp/?productid=9njxknss00wq";

fn validate_open_external_url(raw_url: &str, target_os: &str) -> Result<String, String> {
  let trimmed = raw_url.trim();
  if trimmed.is_empty() {
    return Err("URL must not be empty".to_string());
  }
  if trimmed
    .chars()
    .any(|c| c.is_control() || c == '\0' || c == '\r' || c == '\n' || c == '"')
  {
    return Err("URL contains unsupported control or quote characters".to_string());
  }

  let lower = trimmed.to_ascii_lowercase();
  if lower == ALLOWLISTED_MSSTORE_PDP_URI {
    if target_os != "windows" {
      return Err("Microsoft Store URI is only supported on Windows".to_string());
    }
    return Ok(trimmed.to_string());
  }

  let allowed_web = if let Some(rest) = lower.strip_prefix("https://") {
    !rest.is_empty() && !trimmed.chars().any(char::is_whitespace)
  } else if let Some(rest) = lower.strip_prefix("http://") {
    !rest.is_empty() && !trimmed.chars().any(char::is_whitespace)
  } else if let Some(rest) = lower.strip_prefix("mailto:") {
    !rest.is_empty() && !trimmed.chars().any(|c| c == '\r' || c == '\n')
  } else {
    false
  };

  if !allowed_web {
    return Err("Disallowed URL scheme".to_string());
  }

  Ok(trimmed.to_string())
}

fn build_open_url_command_spec(
  clean_url: &str,
  target_os: &str,
) -> Result<(&'static str, Vec<String>), String> {
  match target_os {
    "windows" => Ok(("explorer.exe", vec![clean_url.to_string()])),
    "macos" => Ok(("open", vec![clean_url.to_string()])),
    "linux" => Ok(("xdg-open", vec![clean_url.to_string()])),
    other => Err(format!("Opening external URLs is unsupported on OS: {}", other)),
  }
}

/// Tauri command: Open an external URL (https/http/mailto or allowlisted
/// Microsoft Store PDP URI) using the native OS launcher without a shell.
#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
  let os = current_reveal_os();
  let clean_url = validate_open_external_url(&url, os)?;
  let (program, args) = build_open_url_command_spec(&clean_url, os)?;
  let mut cmd = Command::new(program);
  cmd.args(&args);
  spawn_detached_helper(cmd)
}

#[cfg(any(target_os = "windows", test))]
fn is_msix_package_full_name_result(code: u32) -> bool {
  // ERROR_INSUFFICIENT_BUFFER (122) when querying buffer length with null ptr,
  // or ERROR_SUCCESS (0) indicates an active MSIX package identity.
  // APPMODEL_ERROR_NO_PACKAGE (15700) indicates unpackaged Win32 (NSIS/MSI/dev).
  code == 122 || code == 0
}

#[cfg(any(target_os = "windows", test))]
fn is_msix_exe_path(path: &Path) -> bool {
  let lower = path.to_string_lossy().to_ascii_lowercase().replace('/', "\\");
  lower.contains("\\windowsapps\\")
}

/// Tauri command: Returns true when running inside a Windows MSIX package
/// (Store install), false for unpackaged NSIS/MSI/dev or non-Windows builds.
#[tauri::command]
pub fn is_msix_package() -> bool {
  #[cfg(target_os = "windows")]
  {
    type GetCurrentPackageFullNameFn = unsafe extern "system" fn(*mut u32, *mut u16) -> u32;
    extern "system" {
      fn GetModuleHandleA(lp_module_name: *const u8) -> *mut core::ffi::c_void;
      fn GetProcAddress(
        h_module: *mut core::ffi::c_void,
        lp_proc_name: *const u8,
      ) -> *mut core::ffi::c_void;
    }

    // Dynamic lookup avoids hard import-lib coupling across MSVC/MinGW toolchains.
    // SAFETY: kernel32.dll is always loaded in Win32 processes and null-terminated
    // ASCII literals are passed with an out-len pointer and null buffer pointer.
    let k32 = unsafe { GetModuleHandleA(b"kernel32.dll\0".as_ptr()) };
    if !k32.is_null() {
      let proc = unsafe { GetProcAddress(k32, b"GetCurrentPackageFullName\0".as_ptr()) };
      if !proc.is_null() {
        let func: GetCurrentPackageFullNameFn = unsafe { std::mem::transmute(proc) };
        let mut len: u32 = 0;
        let code = unsafe { func(&mut len as *mut u32, std::ptr::null_mut()) };
        return is_msix_package_full_name_result(code);
      }
    }

    std::env::current_exe()
      .map(|exe| is_msix_exe_path(&exe))
      .unwrap_or(false)
  }

  #[cfg(not(target_os = "windows"))]
  {
    false
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn build_reveal_command_spec_handles_all_desktop_platforms() {
    let file_path = Path::new("/tmp/workspace/src/main.rs");
    let dir_path = Path::new("/tmp/workspace/src");

    let (mac_bin, mac_args) =
      build_reveal_command_spec(file_path, false, "macos").expect("macOS file reveal");
    assert_eq!(mac_bin, "open");
    assert_eq!(mac_args, vec!["-R", "/tmp/workspace/src/main.rs"]);

    let (linux_bin, linux_args) =
      build_reveal_command_spec(file_path, false, "linux").expect("Linux file reveal");
    assert_eq!(linux_bin, "xdg-open");
    assert_eq!(linux_args, vec!["/tmp/workspace/src"]);

    let (linux_dir_bin, linux_dir_args) =
      build_reveal_command_spec(dir_path, true, "linux").expect("Linux dir reveal");
    assert_eq!(linux_dir_bin, "xdg-open");
    assert_eq!(linux_dir_args, vec!["/tmp/workspace/src"]);

    let win_file = Path::new(r"C:\Projects\HermOS\README.md");
    let (win_bin, win_args) =
      build_reveal_command_spec(win_file, false, "windows").expect("Windows file reveal");
    assert_eq!(win_bin, "explorer.exe");
    assert_eq!(win_args, vec!["/select,", r"C:\Projects\HermOS\README.md"]);

    let win_dir = Path::new(r"C:\Projects\HermOS");
    let (win_dir_bin, win_dir_args) =
      build_reveal_command_spec(win_dir, true, "windows").expect("Windows dir reveal");
    assert_eq!(win_dir_bin, "explorer.exe");
    assert_eq!(win_dir_args, vec![r"C:\Projects\HermOS"]);
  }

  #[test]
  fn build_reveal_command_spec_rejects_unsafe_characters() {
    let err = build_reveal_command_spec(Path::new("bad\"path"), false, "windows")
      .expect_err("quote character must be rejected");
    assert!(err.contains("unsupported"));

    let err_nl = build_reveal_command_spec(Path::new("bad\npath"), false, "linux")
      .expect_err("newline must be rejected");
    assert!(err_nl.contains("unsupported"));
  }

  #[test]
  fn resolve_existing_reveal_path_validates_empty_and_missing_paths() {
    assert!(resolve_existing_reveal_path("   ").is_err());
    let missing = std::env::temp_dir().join("hermos-definitely-missing-reveal-target-xyz");
    assert!(resolve_existing_reveal_path(&missing.to_string_lossy()).is_err());

    let (resolved, is_dir) =
      resolve_existing_reveal_path(&std::env::temp_dir().to_string_lossy())
        .expect("temp dir should resolve");
    assert!(is_dir);
    assert!(resolved.exists());
  }

  #[test]
  fn helper_process_guard_runs_bounded_wait_and_cleans_up() {
    #[cfg(target_os = "windows")]
    let cmd = {
      use std::os::windows::process::CommandExt;
      let mut c = Command::new("cmd");
      c.args(["/C", "exit", "0"]).creation_flags(CREATE_NO_WINDOW);
      c
    };
    #[cfg(unix)]
    let cmd = {
      let mut c = Command::new("true");
      c
    };

    let mut guard = HelperProcessGuard::spawn(cmd).expect("spawn quick helper");
    let status = guard
      .wait_bounded(Some(Duration::from_secs(5)))
      .expect("wait_bounded")
      .expect("helper exited before timeout");
    assert!(status.success());
  }

  #[test]
  fn validate_open_external_url_enforces_strict_allowlist() {
    assert_eq!(
      validate_open_external_url("https://apps.microsoft.com/detail/9NJXKNSS00WQ", "windows")
        .expect("https"),
      "https://apps.microsoft.com/detail/9NJXKNSS00WQ"
    );
    assert_eq!(
      validate_open_external_url("ms-windows-store://pdp/?ProductId=9NJXKNSS00WQ", "windows")
        .expect("allowlisted msstore"),
      "ms-windows-store://pdp/?ProductId=9NJXKNSS00WQ"
    );
    assert!(
      validate_open_external_url("ms-windows-store://pdp/?ProductId=9NJXKNSS00WQ", "macos")
        .is_err()
    );
    assert!(validate_open_external_url("ms-windows-store://home", "windows").is_err());
    assert!(
      validate_open_external_url("ms-windows-store://pdp/?ProductId=OTHER123", "windows").is_err()
    );
    assert!(validate_open_external_url("javascript:alert(1)", "windows").is_err());
    assert!(validate_open_external_url("file:///C:/Windows/win.ini", "windows").is_err());
    assert!(validate_open_external_url("https://example.com\r\nevil", "windows").is_err());
    assert!(validate_open_external_url("https://example.com\"&calc", "windows").is_err());
  }

  #[test]
  fn build_open_url_command_spec_maps_each_desktop_os() {
    assert_eq!(
      build_open_url_command_spec("ms-windows-store://pdp/?ProductId=9NJXKNSS00WQ", "windows")
        .expect("win"),
      (
        "explorer.exe",
        vec!["ms-windows-store://pdp/?ProductId=9NJXKNSS00WQ".to_string()]
      )
    );
    assert_eq!(
      build_open_url_command_spec("https://example.com", "macos").expect("mac"),
      ("open", vec!["https://example.com".to_string()])
    );
    assert_eq!(
      build_open_url_command_spec("https://example.com", "linux").expect("linux"),
      ("xdg-open", vec!["https://example.com".to_string()])
    );
  }

  #[test]
  fn msix_detection_helpers_classify_codes_and_paths() {
    assert!(is_msix_package_full_name_result(122));
    assert!(is_msix_package_full_name_result(0));
    assert!(!is_msix_package_full_name_result(15700));
    assert!(is_msix_exe_path(Path::new(
      r"C:\Program Files\WindowsApps\walidfekik.HermOSIDE_1.1.5.0_x64__abc\app.exe"
    )));
    assert!(!is_msix_exe_path(Path::new(
      r"C:\Users\alice\AppData\Local\HermOS IDE\app.exe"
    )));
  }
}

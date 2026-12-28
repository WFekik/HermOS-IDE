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
const ALLOWLISTED_MSSTORE_UPDATES_URI: &str = "ms-windows-store://downloadsandupdates";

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
  if lower == ALLOWLISTED_MSSTORE_PDP_URI || lower == ALLOWLISTED_MSSTORE_UPDATES_URI {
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

#[cfg(any(not(target_os = "windows"), test))]
fn build_open_url_command_spec(
  clean_url: &str,
  target_os: &str,
) -> Result<(&'static str, Vec<String>), String> {
  match target_os {
    "macos" => Ok(("open", vec![clean_url.to_string()])),
    "linux" => Ok(("xdg-open", vec![clean_url.to_string()])),
    "windows" => Err("Windows URLs are opened with ShellExecuteW".to_string()),
    other => Err(format!("Opening external URLs is unsupported on OS: {}", other)),
  }
}

#[cfg(target_os = "windows")]
#[link(name = "shell32")]
extern "system" {
  fn ShellExecuteW(
    hwnd: *mut core::ffi::c_void,
    lpoperation: *const u16,
    lpfile: *const u16,
    lpparameters: *const u16,
    lpdirectory: *const u16,
    nshowcmd: i32,
  ) -> *mut core::ffi::c_void;
}

/// ShellExecuteW reports failure through its return value, unlike spawning
/// `explorer.exe` (which succeeds even when the protocol handler does
/// nothing). That difference is what lets the Store fallbacks actually run.
#[cfg(target_os = "windows")]
fn open_url_on_windows(url: &str) -> Result<(), String> {
  use std::os::windows::ffi::OsStrExt;

  let wide: Vec<u16> = std::ffi::OsStr::new(url)
    .encode_wide()
    .chain(std::iter::once(0))
    .collect();
  // SAFETY: `wide` is a null-terminated UTF-16 string that outlives the call;
  // all optional pointers are null (default verb, no parameters/directory).
  let code = unsafe {
    ShellExecuteW(
      std::ptr::null_mut(),
      std::ptr::null(),
      wide.as_ptr(),
      std::ptr::null(),
      std::ptr::null(),
      1, // SW_SHOWNORMAL
    )
  } as isize;

  if shell_execute_succeeded(code) {
    Ok(())
  } else {
    Err(format!("Failed to open URL (ShellExecuteW error {code})"))
  }
}

#[cfg(any(target_os = "windows", test))]
fn shell_execute_succeeded(code: isize) -> bool {
  // ShellExecuteW returns a value <= 32 on failure (see SE_ERR_*).
  code > 32
}

/// Tauri command: Open an external URL (https/http/mailto or allowlisted
/// Microsoft Store URIs) with the native OS launcher, never through a shell.
#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
  let os = current_reveal_os();
  let clean_url = validate_open_external_url(&url, os)?;

  #[cfg(target_os = "windows")]
  {
    open_url_on_windows(&clean_url)
  }

  #[cfg(not(target_os = "windows"))]
  {
    let (program, args) = build_open_url_command_spec(&clean_url, os)?;
    let mut cmd = Command::new(program);
    cmd.args(&args);
    spawn_detached_helper(cmd)
  }
}

#[cfg(any(target_os = "windows", test))]
fn msix_package_state_from_code(code: u32) -> Option<bool> {
  // ERROR_INSUFFICIENT_BUFFER (122) when querying buffer length with null ptr,
  // or ERROR_SUCCESS (0) indicates an active MSIX package identity.
  // APPMODEL_ERROR_NO_PACKAGE (15700) indicates unpackaged Win32 (NSIS/MSI/dev).
  // Anything else is inconclusive and must not be reported as legacy.
  match code {
    122 | 0 => Some(true),
    15700 => Some(false),
    _ => None,
  }
}

#[cfg(any(target_os = "windows", test))]
fn is_msix_exe_path(path: &Path) -> bool {
  let lower = path.to_string_lossy().to_ascii_lowercase().replace('/', "\\");
  lower.contains("\\windowsapps\\")
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallChannel {
  Msix,
  Nsis,
  Msi,
  Macos,
  Linux,
  Unknown,
}

#[cfg(any(target_os = "windows", test))]
fn has_nsis_uninstaller(exe_dir: &Path) -> bool {
  let Ok(entries) = std::fs::read_dir(exe_dir) else {
    return false;
  };
  entries.flatten().any(|entry| {
    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
    name == "uninstall.exe" || (name.starts_with("uninstall ") && name.ends_with(".exe"))
  })
}

#[cfg(target_os = "windows")]
fn is_msi_install_dir(exe_dir: &Path) -> bool {
  use std::os::windows::process::CommandExt;
  let norm_dir = exe_dir
    .to_string_lossy()
    .to_ascii_lowercase()
    .replace('/', "\\");
  let norm_dir = norm_dir.trim_end_matches('\\');
  let script = r#"
    @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*') |
      ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } |
      Where-Object { $_.DisplayName -eq 'HermOS IDE' -and $_.UninstallString -match 'msiexec' } |
      ForEach-Object { $_.InstallLocation }
  "#;
  let mut cmd = Command::new("powershell");
  cmd.args(["-NoProfile", "-NonInteractive", "-Command", script]);
  cmd.creation_flags(CREATE_NO_WINDOW);
  let Ok(out) = cmd.output() else {
    return false;
  };
  let text = String::from_utf8_lossy(&out.stdout);
  for line in text.lines() {
    let loc = line
      .trim()
      .trim_matches('"')
      .to_ascii_lowercase()
      .replace('/', "\\");
    let loc = loc.trim_end_matches('\\');
    if !loc.is_empty() && loc == norm_dir {
      return true;
    }
  }
  false
}

#[cfg(any(target_os = "windows", test))]
fn install_channel_from_bundle_type(bundle: Option<tauri::utils::config::BundleType>) -> Option<InstallChannel> {
  use tauri::utils::config::BundleType;
  match bundle {
    Some(BundleType::Nsis) => Some(InstallChannel::Nsis),
    Some(BundleType::Msi) => Some(InstallChannel::Msi),
    Some(BundleType::App) | Some(BundleType::Dmg) => Some(InstallChannel::Macos),
    Some(BundleType::Deb) | Some(BundleType::Rpm) | Some(BundleType::AppImage) => Some(InstallChannel::Linux),
    _ => None,
  }
}

/// Detect the exact installation/distribution channel of this running binary so
/// each package format (MSIX, NSIS, MSI, macOS, Linux) stays strictly isolated
/// and pulls updates exclusively from its own authoritative source.
#[tauri::command]
pub fn get_install_channel() -> InstallChannel {
  #[cfg(target_os = "windows")]
  {
    match is_msix_package() {
      Some(true) => InstallChannel::Msix,
      Some(false) => {
        // Match tauri-plugin-updater's own patched binary marker first (fast,
        // no registry dependency on WiX ARPINSTALLLOCATION).
        if let Some(channel) = install_channel_from_bundle_type(tauri::utils::platform::bundle_type()) {
          return channel;
        }
        if let Ok(exe) = std::env::current_exe() {
          if let Some(parent) = exe.parent() {
            if has_nsis_uninstaller(parent) {
              return InstallChannel::Nsis;
            }
            if is_msi_install_dir(parent) {
              return InstallChannel::Msi;
            }
          }
        }
        // Unpackaged non-Store Windows install: never route to Microsoft Store.
        InstallChannel::Unknown
      }
      None => InstallChannel::Unknown,
    }
  }

  #[cfg(target_os = "macos")]
  {
    InstallChannel::Macos
  }

  #[cfg(all(unix, not(target_os = "macos")))]
  {
    InstallChannel::Linux
  }

  #[cfg(not(any(target_os = "windows", unix)))]
  {
    InstallChannel::Unknown
  }
}

/// Tauri command: Some(true) when running inside a Windows MSIX package
/// (Store install), Some(false) for unpackaged NSIS/MSI/dev or non-Windows
/// builds, and None when the probe was inconclusive (never report legacy).
#[tauri::command]
pub fn is_msix_package() -> Option<bool> {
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
        if let Some(state) = msix_package_state_from_code(code) {
          return Some(state);
        }
      }
    }

    std::env::current_exe()
      .ok()
      .map(|exe| Some(is_msix_exe_path(&exe)))
      .unwrap_or(None)
  }

  #[cfg(not(target_os = "windows"))]
  {
    Some(false)
  }
}

/// Marker written after the Store desktop shortcut is created once, so a
/// shortcut the user deleted is not resurrected on every launch.
#[cfg(target_os = "windows")]
const DESKTOP_SHORTCUT_MARKER: &str = ".desktop_shortcut_created";
#[cfg(target_os = "windows")]
const DESKTOP_SHORTCUT_FILE: &str = "HermOS IDE.lnk";

/// `shell:AppsFolder` target for a packaged app: stable across Store updates,
/// unlike the versioned WindowsApps executable path.
#[cfg(any(target_os = "windows", test))]
fn apps_folder_target(aumid: &str) -> String {
  format!("shell:AppsFolder\\{aumid}")
}

/// Create a Desktop shortcut for Microsoft Store (MSIX) installs on first
/// launch. MSIX has no installer hooks, so the app does it once itself.
#[cfg(target_os = "windows")]
pub fn ensure_store_desktop_shortcut(app: &tauri::AppHandle) {
  use tauri::Manager;
  if !matches!(is_msix_package(), Some(true)) {
    return;
  }
  let Ok(app_data) = app.path().app_data_dir() else {
    return;
  };
  let marker = app_data.join(DESKTOP_SHORTCUT_MARKER);
  if marker.exists() {
    return;
  }
  match create_store_desktop_shortcut() {
    Ok(path) => {
      log::info!("[shortcut] Desktop shortcut created at {}", path.display());
      let _ = std::fs::write(&marker, b"1");
    }
    Err(e) => log::warn!("[shortcut] Could not create Desktop shortcut: {e}"),
  }
}

#[cfg(not(target_os = "windows"))]
pub fn ensure_store_desktop_shortcut(_app: &tauri::AppHandle) {}

#[cfg(target_os = "windows")]
fn wide_null(value: &str) -> Vec<u16> {
  use std::os::windows::ffi::OsStrExt;
  std::ffi::OsStr::new(value)
    .encode_wide()
    .chain(std::iter::once(0))
    .collect()
}

/// Full application user model id of the running package, via the same
/// dynamic kernel32 lookup used by `is_msix_package` (no import-lib coupling).
#[cfg(target_os = "windows")]
fn current_aumid() -> Option<String> {
  type GetAumidFn = unsafe extern "system" fn(*mut u32, *mut u16) -> u32;
  extern "system" {
    fn GetModuleHandleA(lp_module_name: *const u8) -> *mut core::ffi::c_void;
    fn GetProcAddress(
      h_module: *mut core::ffi::c_void,
      lp_proc_name: *const u8,
    ) -> *mut core::ffi::c_void;
  }

  // ERROR_INSUFFICIENT_BUFFER: the length-only probe succeeded.
  const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
  // SAFETY: kernel32 is loaded in every Win32 process; the API is called with
  // a valid out-length pointer and either a null or a sized buffer.
  let k32 = unsafe { GetModuleHandleA(b"kernel32.dll\0".as_ptr()) };
  if k32.is_null() {
    return None;
  }
  let proc = unsafe { GetProcAddress(k32, b"GetCurrentApplicationUserModelId\0".as_ptr()) };
  if proc.is_null() {
    return None;
  }
  let func: GetAumidFn = unsafe { std::mem::transmute(proc) };
  let mut len: u32 = 0;
  let code = unsafe { func(&mut len, std::ptr::null_mut()) };
  if code != ERROR_INSUFFICIENT_BUFFER || len == 0 {
    return None;
  }
  let mut buf = vec![0u16; len as usize];
  let code = unsafe { func(&mut len, buf.as_mut_ptr()) };
  if code != 0 {
    return None;
  }
  let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
  Some(String::from_utf16_lossy(&buf[..end]))
}

#[cfg(target_os = "windows")]
fn desktop_dir() -> Result<std::path::PathBuf, String> {
  use windows::Win32::System::Com::CoTaskMemFree;
  use windows::Win32::UI::Shell::{SHGetKnownFolderPath, FOLDERID_Desktop, KF_FLAG_DEFAULT};

  let raw = unsafe { SHGetKnownFolderPath(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None) }
    .map_err(|e| e.to_string())?;
  let value = unsafe { raw.to_string() }.map_err(|e| e.to_string());
  unsafe { CoTaskMemFree(Some(raw.as_ptr() as *const core::ffi::c_void)) };
  value.map(std::path::PathBuf::from)
}

/// Writes `%USERPROFILE%\Desktop\HermOS IDE.lnk` pointing at the packaged app
/// through its AUMID (survives Store updates). Runs on a worker thread with
/// its own COM apartment.
#[cfg(target_os = "windows")]
fn create_store_desktop_shortcut() -> Result<std::path::PathBuf, String> {
  use windows::core::Interface;
  use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED,
  };
  use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

  let aumid = current_aumid().ok_or_else(|| "no package identity".to_string())?;
  let target = wide_null(&apps_folder_target(&aumid));
  let desktop = desktop_dir()?;
  let default_shortcut = desktop.join(DESKTOP_SHORTCUT_FILE);
  // Keep side-by-side NSIS/MSI installs isolated: never overwrite an existing
  // Desktop shortcut that belongs to another edition.
  let shortcut = if default_shortcut.exists() {
    desktop.join("HermOS IDE (Store).lnk")
  } else {
    default_shortcut
  };
  let shortcut_wide = wide_null(&shortcut.to_string_lossy());
  let exe = std::env::current_exe().map_err(|e| e.to_string())?;
  let exe_wide = wide_null(&exe.to_string_lossy());
  let description = wide_null("HermOS IDE");

  // SAFETY: all pointers come from null-terminated wide buffers that outlive
  // the calls; COM is initialized and uninitialized on this thread, and every
  // HRESULT is checked.
  unsafe {
    let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    if hr.is_err() {
      return Err(format!("CoInitializeEx failed: {hr:?}"));
    }
    let result = (|| -> Result<(), String> {
      let link: IShellLinkW =
        CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;

      let mut pidl = std::ptr::null_mut();
      windows::Win32::UI::Shell::SHParseDisplayName(
        windows::core::PCWSTR(target.as_ptr()),
        None,
        &mut pidl,
        0,
        None,
      )
      .map_err(|e| format!("SHParseDisplayName: {e}"))?;
      let set_id = link.SetIDList(pidl);
      windows::Win32::System::Com::CoTaskMemFree(Some(pidl as *const core::ffi::c_void));
      set_id.map_err(|e| e.to_string())?;

      let _ = link.SetIconLocation(windows::core::PCWSTR(exe_wide.as_ptr()), 0);
      let _ = link.SetDescription(windows::core::PCWSTR(description.as_ptr()));

      let persist: IPersistFile = link.cast().map_err(|e| e.to_string())?;
      persist
        .Save(windows::core::PCWSTR(shortcut_wide.as_ptr()), true)
        .map_err(|e| e.to_string())?;
      Ok(())
    })();
    CoUninitialize();
    result.map(|()| shortcut)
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
    assert_eq!(
      validate_open_external_url("ms-windows-store://downloadsandupdates", "windows")
        .expect("allowlisted msstore updates"),
      "ms-windows-store://downloadsandupdates"
    );
    assert!(
      validate_open_external_url("ms-windows-store://pdp/?ProductId=9NJXKNSS00WQ", "macos")
        .is_err()
    );
    assert!(
      validate_open_external_url("ms-windows-store://downloadsandupdates", "linux").is_err()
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
  fn build_open_url_command_spec_maps_mac_and_linux() {
    assert_eq!(
      build_open_url_command_spec("https://example.com", "macos").expect("mac"),
      ("open", vec!["https://example.com".to_string()])
    );
    assert_eq!(
      build_open_url_command_spec("https://example.com", "linux").expect("linux"),
      ("xdg-open", vec!["https://example.com".to_string()])
    );
    assert!(build_open_url_command_spec("https://example.com", "windows").is_err());
  }

  #[test]
  fn shell_execute_succeeded_rejects_error_codes() {
    assert!(shell_execute_succeeded(33));
    assert!(shell_execute_succeeded(42));
    assert!(!shell_execute_succeeded(0));
    assert!(!shell_execute_succeeded(2));
    assert!(!shell_execute_succeeded(31));
    assert!(!shell_execute_succeeded(32));
  }

  #[test]
  fn msix_detection_helpers_classify_codes_and_paths() {
    assert_eq!(msix_package_state_from_code(122), Some(true));
    assert_eq!(msix_package_state_from_code(0), Some(true));
    assert_eq!(msix_package_state_from_code(15700), Some(false));
    assert_eq!(msix_package_state_from_code(1168), None);
    assert!(is_msix_exe_path(Path::new(
      r"C:\Program Files\WindowsApps\walidfekik.HermOSIDE_1.1.5.0_x64__abc\app.exe"
    )));
    assert!(!is_msix_exe_path(Path::new(
      r"C:\Users\alice\AppData\Local\HermOS IDE\app.exe"
    )));
  }

  #[test]
  fn apps_folder_target_uses_the_packaged_identity() {
    assert_eq!(
      apps_folder_target("walidfekik.HermOSIDE_8j3q!HermOSIDE"),
      "shell:AppsFolder\\walidfekik.HermOSIDE_8j3q!HermOSIDE"
    );
  }

  #[test]
  fn has_nsis_uninstaller_detects_only_nsis_uninstall_binaries() {
    let dir = std::env::temp_dir().join("hermos-nsis-detect-test");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create dir");
    assert!(!has_nsis_uninstaller(&dir));

    std::fs::write(dir.join("app.exe"), b"x").expect("write app");
    assert!(!has_nsis_uninstaller(&dir));

    std::fs::write(dir.join("uninstall.exe"), b"x").expect("write uninstall");
    assert!(has_nsis_uninstaller(&dir));

    std::fs::remove_file(dir.join("uninstall.exe")).expect("rm uninstall");
    std::fs::write(dir.join("Uninstall HermOS IDE.exe"), b"x").expect("write named uninstall");
    assert!(has_nsis_uninstaller(&dir));

    std::fs::remove_dir_all(&dir).expect("cleanup");
  }

  #[test]
  fn install_channel_serializes_lowercase_strings() {
    assert_eq!(serde_json::to_value(InstallChannel::Msix).unwrap(), "msix");
    assert_eq!(serde_json::to_value(InstallChannel::Nsis).unwrap(), "nsis");
    assert_eq!(serde_json::to_value(InstallChannel::Msi).unwrap(), "msi");
    assert_eq!(serde_json::to_value(InstallChannel::Macos).unwrap(), "macos");
    assert_eq!(serde_json::to_value(InstallChannel::Linux).unwrap(), "linux");
    assert_eq!(serde_json::to_value(InstallChannel::Unknown).unwrap(), "unknown");
  }

  #[test]
  fn install_channel_from_bundle_type_maps_all_direct_bundles() {
    use tauri::utils::config::BundleType;
    assert_eq!(install_channel_from_bundle_type(Some(BundleType::Nsis)), Some(InstallChannel::Nsis));
    assert_eq!(install_channel_from_bundle_type(Some(BundleType::Msi)), Some(InstallChannel::Msi));
    assert_eq!(install_channel_from_bundle_type(Some(BundleType::App)), Some(InstallChannel::Macos));
    assert_eq!(install_channel_from_bundle_type(Some(BundleType::Dmg)), Some(InstallChannel::Macos));
    assert_eq!(install_channel_from_bundle_type(Some(BundleType::Deb)), Some(InstallChannel::Linux));
    assert_eq!(install_channel_from_bundle_type(Some(BundleType::AppImage)), Some(InstallChannel::Linux));
    assert_eq!(install_channel_from_bundle_type(None), None);
  }
}

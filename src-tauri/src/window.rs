use std::process::{Command, Stdio};
#[cfg(unix)]
use std::time::Duration;
use tauri::{WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Create the single main desktop window (starting on `splash.html` while the
/// Node sidecar boots in the background).
///
/// - **macOS**: uses native decorations with `TitleBarStyle::Overlay` and
///   `hidden_title(true)` so native traffic lights render cleanly inside the
///   top bar (matching `top-bar.tsx`'s `!isMacPlatform()` gate and `ps-[80px]` inset).
/// - **Windows / Linux**: frameless (`decorations(false)`) with custom React
///   window controls (`WindowControls` / splash chrome).
pub(crate) fn create_main_window(
  app_handle: &tauri::AppHandle,
) -> Result<(), Box<dyn std::error::Error>> {
  let builder = WebviewWindowBuilder::new(
    app_handle,
    "main",
    WebviewUrl::App("splash.html".into()),
  )
  .title("HermOS IDE")
  .inner_size(1280.0, 800.0)
  .min_inner_size(900.0, 600.0)
  .shadow(true)
  .resizable(true)
  .center();

  #[cfg(target_os = "macos")]
  let builder = builder
    .decorations(true)
    .title_bar_style(tauri::TitleBarStyle::Overlay)
    .hidden_title(true);

  #[cfg(not(target_os = "macos"))]
  let builder = builder.decorations(false);

  match builder.build() {
    Ok(_w) => Ok(()),
    Err(e) => {
      let msg = e.to_string();
      let hint = format_window_build_error(&msg, std::env::consts::OS);
      eprintln!("{}", hint);
      let err_file = std::env::temp_dir().join("hermos-startup-error.txt");
      let _ = std::fs::write(&err_file, format!("{}\n", hint));
      show_native_error("HermOS IDE - Startup Error", &hint);
      Err(e.into())
    }
  }
}

fn format_window_build_error(msg: &str, target_os: &str) -> String {
  if msg.contains("splash") || msg.contains("not found") || msg.contains("404") {
    return format!(
      "Splash asset missing (splash.html not in frontendDist): {}",
      msg
    );
  }
  match target_os {
    "windows" => format!(
      "Failed to create application window (WebView2 may be missing or corrupted): {}",
      msg
    ),
    "macos" => format!(
      "Failed to create application window (WKWebView initialization failed): {}",
      msg
    ),
    _ => format!(
      "Failed to create application window (WebKitGTK may be missing or failed to initialize): {}",
      msg
    ),
  }
}

#[cfg(any(target_os = "windows", test))]
fn sanitize_powershell_text(raw: &str) -> String {
  raw
    .replace('\'', "''")
    .chars()
    .filter(|&c| c != '\r' && c != '\n' && c != '\0')
    .collect()
}

#[cfg(any(target_os = "windows", test))]
fn build_powershell_error_script(title: &str, msg: &str) -> String {
  let safe_msg = sanitize_powershell_text(msg);
  let safe_title = sanitize_powershell_text(title);
  format!(
    "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('{msg}', '{title}', 'OK', 'Error') | Out-Null",
    msg = safe_msg,
    title = safe_title
  )
}

#[cfg(any(target_os = "macos", test))]
fn escape_applescript_string_expr(raw: &str) -> String {
  let mut out = String::from("\"");
  let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
  for ch in normalized.chars() {
    match ch {
      '\\' => out.push_str("\\\\"),
      '"' => out.push_str("\\\""),
      '\n' => out.push_str("\" & linefeed & \""),
      c if c.is_control() => {}
      c => out.push(c),
    }
  }
  out.push('"');
  out
}

#[cfg(any(target_os = "macos", test))]
fn build_macos_error_script(title: &str, msg: &str) -> String {
  let msg_expr = escape_applescript_string_expr(msg);
  let title_expr = escape_applescript_string_expr(title);
  format!(
    "display dialog {} with title {} buttons {{\"OK\"}} default button \"OK\" with icon stop",
    msg_expr, title_expr
  )
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn sanitize_dialog_text(raw: &str) -> String {
  raw
    .chars()
    .filter(|&c| c == '\n' || !c.is_control())
    .collect()
}

/// Show a fatal error dialog using the host OS's native toolkit so failures
/// before the WebView opens remain visible in GUI launches.
pub(crate) fn show_native_error(title: &str, msg: &str) {
  #[cfg(target_os = "windows")]
  {
    use std::os::windows::process::CommandExt;
    let script = build_powershell_error_script(title, msg);
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    cmd.stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    if let Ok(mut guard) = crate::commands::HelperProcessGuard::spawn(cmd) {
      let _ = guard.wait_bounded(None);
    }
  }

  #[cfg(target_os = "macos")]
  {
    let script = build_macos_error_script(title, msg);
    let mut cmd = Command::new("osascript");
    cmd.args(["-e", &script]);
    cmd.stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null());
    if let Ok(mut guard) = crate::commands::HelperProcessGuard::spawn(cmd) {
      let _ = guard.wait_bounded(Some(Duration::from_secs(120)));
    }
  }

  #[cfg(all(unix, not(target_os = "macos")))]
  {
    let safe_title = sanitize_dialog_text(title);
    let safe_msg = sanitize_dialog_text(msg);

    let mut zenity = Command::new("zenity");
    zenity.args([
      "--error",
      "--no-markup",
      &format!("--title={}", safe_title),
      &format!("--text={}", safe_msg),
    ]);
    zenity
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null());

    if let Ok(mut guard) = crate::commands::HelperProcessGuard::spawn(zenity) {
      let _ = guard.wait_bounded(Some(Duration::from_secs(120)));
      return;
    }

    let mut kdialog = Command::new("kdialog");
    kdialog.args(["--error", &safe_msg, "--title", &safe_title]);
    kdialog
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null());

    if let Ok(mut guard) = crate::commands::HelperProcessGuard::spawn(kdialog) {
      let _ = guard.wait_bounded(Some(Duration::from_secs(120)));
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn format_window_build_error_tailors_platform_runtime_hint() {
    assert!(format_window_build_error("404 splash.html", "linux").contains("Splash asset missing"));
    assert!(format_window_build_error("init failed", "windows").contains("WebView2"));
    assert!(format_window_build_error("init failed", "macos").contains("WKWebView"));
    assert!(format_window_build_error("init failed", "linux").contains("WebKitGTK"));
  }

  #[test]
  fn powershell_error_script_escapes_quotes_and_strips_newlines() {
    let script = build_powershell_error_script("App's Title", "Line 1\r\nLine '2'\0");
    assert!(script.contains("'Line 1Line ''2'''"));
    assert!(script.contains("'App''s Title'"));
    assert!(!script.contains('\n'));
    assert!(!script.contains('\0'));
  }

  #[test]
  fn macos_applescript_escapes_quotes_backslashes_and_newlines() {
    let script = build_macos_error_script(
      "HermOS \"Error\"",
      "Path C:\\tmp\\a\nFailed \"badly\"",
    );
    assert!(script.contains("with title \"HermOS \\\"Error\\\"\""));
    assert!(script.contains("\"Path C:\\\\tmp\\\\a\" & linefeed & \"Failed \\\"badly\\\"\""));
  }

  #[test]
  fn sanitize_dialog_text_preserves_newlines_and_strips_control_chars() {
    let clean = sanitize_dialog_text("Hello\0\x07\nWorld");
    assert_eq!(clean, "Hello\nWorld");
  }
}

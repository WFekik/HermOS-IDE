use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(unix)]
use std::time::Duration;
use tauri::{WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Returns true when `url` targets the static `splash.html` asset.
pub(crate) fn is_splash_url(url: &tauri::Url) -> bool {
  let path = url.path().to_ascii_lowercase();
  if path != "/splash.html" && !path.ends_with("/splash.html") {
    return false;
  }
  let scheme = url.scheme().to_ascii_lowercase();
  let host = url.host_str().unwrap_or("").to_ascii_lowercase();
  scheme == "tauri" || scheme == "file" || host == "tauri.localhost"
}

/// Returns true when `url` targets the local Next.js backend server. When
/// `expected_port` is given (the booted sidecar's port), URLs on any other
/// port are rejected — the navigation gate uses this so no other loopback
/// service can occupy the shell window.
pub(crate) fn is_backend_app_url(url: &tauri::Url, expected_port: Option<u16>) -> bool {
  let scheme = url.scheme().to_ascii_lowercase();
  if scheme != "http" && scheme != "https" {
    return false;
  }
  let host = url.host_str().unwrap_or("").to_ascii_lowercase();
  if host != "127.0.0.1" && host != "localhost" {
    return false;
  }
  match expected_port {
    Some(port) => url.port() == Some(port),
    None => true,
  }
}

/// Pure navigation gate for the main window: once the backend app has been
/// reached, never allow WebView back-navigation (Mouse4, Alt+Left, swipe) to
/// return to `splash.html`. `about:blank` is never a valid shell document —
/// automation attached to the shared CDP endpoint can otherwise blank the
/// whole IDE by navigating the active tab.
pub(crate) fn should_allow_main_navigation(
  url: &tauri::Url,
  has_left_splash: bool,
  expected_port: Option<u16>,
) -> bool {
  if url.scheme() == "about" {
    return false;
  }
  if has_left_splash && is_splash_url(url) {
    return false;
  }
  // Once the backend shell is up, http(s) navigations must stay on the
  // backend's own port: the capability ACL (capabilities/default.json)
  // grants the main window's full IPC surface to any loopback origin
  // matching its `3*` remote glob, so an unguarded navigation to another
  // local service would hand it the bridge.
  if has_left_splash {
    let scheme = url.scheme().to_ascii_lowercase();
    if scheme == "http" || scheme == "https" {
      return is_backend_app_url(url, expected_port);
    }
  }
  true
}

/// Shared flags tracking the main window's boot progress out of `splash.html`:
/// `left_splash` flips when the navigation to the backend is policy-approved,
/// `backend_committed` flips only once the WebView actually commits the
/// backend document (wry reports page-load events from `didCommitNavigation`).
pub(crate) struct SplashNavState {
  left_splash: Arc<AtomicBool>,
  backend_committed: Arc<AtomicBool>,
}

impl SplashNavState {
  pub(crate) fn new() -> Self {
    Self {
      left_splash: Arc::new(AtomicBool::new(false)),
      backend_committed: Arc::new(AtomicBool::new(false)),
    }
  }

  pub(crate) fn flag(&self) -> Arc<AtomicBool> {
    Arc::clone(&self.left_splash)
  }

  pub(crate) fn commit_flag(&self) -> Arc<AtomicBool> {
    Arc::clone(&self.backend_committed)
  }
}

/// Wait up to `max_wait` for the backend document to commit. A policy-approved
/// navigation can still be refused before commit with no error surface (e.g.
/// macOS system proxy routing or ATS blocking plain HTTP to the loopback
/// host), which would otherwise leave the splash on screen forever.
pub(crate) fn wait_for_backend_commit(
  committed: &AtomicBool,
  max_wait: std::time::Duration,
  poll_interval: std::time::Duration,
) -> bool {
  let deadline = std::time::Instant::now() + max_wait;
  loop {
    if committed.load(Ordering::Acquire) {
      return true;
    }
    if std::time::Instant::now() >= deadline {
      return false;
    }
    std::thread::sleep(poll_interval);
  }
}

/// Build the guarded JS snippet that replaces `splash.html` in WebView history
/// at most once, coordinating with `public/tauri-window-controls.js`.
pub(crate) fn build_splash_redirect_script(target_url: &str) -> Option<String> {
  let quoted_url = serde_json::to_string(target_url).ok()?;
  Some(format!(
    "if(!window.__hermosRedirecting){{window.__hermosRedirecting=true;try{{window.location.replace({quoted_url});}}catch(e){{window.__hermosRedirecting=false;}}}}"
  ))
}

/// Wait up to `max_wait` for the splash-to-backend navigation to start/commit.
/// Prefers `nav_started` (updated directly in `on_navigation`) so we avoid
/// polling `WKWebView.URL()` mid-navigation on macOS.
fn wait_for_splash_exit(
  nav_started: Option<&AtomicBool>,
  mut is_url_left: impl FnMut() -> bool,
  max_wait: std::time::Duration,
  poll_interval: std::time::Duration,
) -> bool {
  let deadline = std::time::Instant::now() + max_wait;
  loop {
    let left = match nav_started {
      Some(flag) => flag.load(Ordering::Acquire),
      None => is_url_left(),
    };
    if left {
      return true;
    }
    if std::time::Instant::now() >= deadline {
      return false;
    }
    std::thread::sleep(poll_interval);
  }
}

/// Replace `splash.html` in WebView history via `window.location.replace(...)`
/// so `splash.html` does not linger as a back-navigation target, waiting for
/// the backend navigation to begin (bounded to 3s for cold-boot SSR).
/// Skips both `eval` and fallback `navigate` when `splash.html` already
/// triggered the redirect itself.
pub(crate) fn replace_splash_location(
  window: &tauri::WebviewWindow,
  target_url: &str,
  nav_started: Option<&AtomicBool>,
) -> bool {
  if nav_started.is_some_and(|flag| flag.load(Ordering::Acquire)) {
    return true;
  }
  let Some(script) = build_splash_redirect_script(target_url) else {
    return false;
  };
  if window.eval(&script).is_err() {
    return false;
  }
  wait_for_splash_exit(
    nav_started,
    || window.url().is_ok_and(|current| !is_splash_url(&current)),
    std::time::Duration::from_millis(3000),
    std::time::Duration::from_millis(25),
  )
}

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
  has_left_splash: Arc<AtomicBool>,
  backend_committed: Arc<AtomicBool>,
) -> Result<(), Box<dyn std::error::Error>> {
  let nav_left_splash = Arc::clone(&has_left_splash);
  let nav_committed = Arc::clone(&backend_committed);
  let nav_app = app_handle.clone();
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
  .center()
  .on_page_load(move |_window, payload| {
    let url = payload.url();
    if is_backend_app_url(url, None) {
      nav_committed.store(true, Ordering::Release);
    }
    log::info!(
      "Main window page load {:?}: {}{}",
      payload.event(),
      url.origin().ascii_serialization(),
      url.path()
    );
  })
  .on_navigation(move |url| {
    // Resolved at navigation time: the sidecar picks its port during boot,
    // so the expected port is only known once boot stored it.
    let expected_port = crate::backend_expected_port(&nav_app);
    if is_backend_app_url(url, expected_port) {
      nav_left_splash.store(true, Ordering::Release);
    }
    should_allow_main_navigation(
      url,
      nav_left_splash.load(Ordering::Acquire),
      expected_port,
    )
  });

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

  #[test]
  fn splash_navigation_guard_allows_initial_load_and_blocks_return_to_splash() {
    let win_splash: tauri::Url = "http://tauri.localhost/splash.html".parse().unwrap();
    let mac_splash: tauri::Url = "tauri://localhost/splash.html".parse().unwrap();
    let backend: tauri::Url = "http://127.0.0.1:3001/?v=1.1.5".parse().unwrap();
    let localhost_backend: tauri::Url = "http://localhost:3001/?v=1.6.2".parse().unwrap();

    assert!(is_splash_url(&win_splash));
    assert!(is_splash_url(&mac_splash));
    assert!(!is_splash_url(&backend));
    assert!(!is_splash_url(&localhost_backend));
    assert!(is_backend_app_url(&backend, Some(3001)));
    assert!(!is_backend_app_url(&backend, Some(3002)));
    assert!(is_backend_app_url(&backend, None));
    assert!(is_backend_app_url(&localhost_backend, Some(3001)));
    assert!(!is_backend_app_url(&localhost_backend, Some(3002)));
    assert!(!is_backend_app_url(&win_splash, None));
    assert!(!is_backend_app_url(&mac_splash, None));

    // Initial boot: splash allowed before reaching backend.
    assert!(should_allow_main_navigation(&win_splash, false, Some(3001)));
    assert!(should_allow_main_navigation(&mac_splash, false, Some(3001)));
    assert!(should_allow_main_navigation(&backend, false, Some(3001)));

    // Once backend app has loaded, returning to splash is blocked.
    assert!(!should_allow_main_navigation(&win_splash, true, Some(3001)));
    assert!(!should_allow_main_navigation(&mac_splash, true, Some(3001)));
    assert!(should_allow_main_navigation(&backend, true, Some(3001)));
    assert!(should_allow_main_navigation(&localhost_backend, true, Some(3001)));

    // A different loopback port after the backend is reached would inherit
    // the window's IPC capability grant — block it.
    let other_port: tauri::Url = "http://127.0.0.1:3099/attacker".parse().unwrap();
    assert!(!should_allow_main_navigation(&other_port, true, Some(3001)));
    // Before the backend is reached the permissive legacy behavior stays so
    // the boot navigation itself is never blocked.
    assert!(should_allow_main_navigation(&other_port, false, Some(3001)));
  }

  #[test]
  fn main_navigation_guard_never_allows_blank_documents() {
    let about: tauri::Url = "about:blank".parse().unwrap();
    assert!(!should_allow_main_navigation(&about, false, None));
    assert!(!should_allow_main_navigation(&about, true, None));
  }

  #[test]
  fn splash_redirect_script_guards_against_duplicate_replace() {
    let script = build_splash_redirect_script("http://127.0.0.1:3001/?v=1.5.0")
      .expect("valid target URL script");
    assert!(script.contains("window.__hermosRedirecting"));
    assert!(script.contains("window.location.replace(\"http://127.0.0.1:3001/?v=1.5.0\")"));
    assert!(script.contains("catch(e)"));
  }

  #[test]
  fn wait_for_backend_commit_resolves_on_flag_and_is_bounded_when_missing() {
    let committed = AtomicBool::new(true);
    let started = std::time::Instant::now();
    assert!(wait_for_backend_commit(
      &committed,
      std::time::Duration::from_secs(5),
      std::time::Duration::from_millis(5),
    ));
    assert!(started.elapsed() < std::time::Duration::from_secs(1));

    let missing = AtomicBool::new(false);
    let started = std::time::Instant::now();
    assert!(!wait_for_backend_commit(
      &missing,
      std::time::Duration::from_millis(30),
      std::time::Duration::from_millis(5),
    ));
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
  }

  #[test]
  fn splash_nav_state_tracks_left_splash_and_backend_commit_separately() {
    let state = SplashNavState::new();
    let left = state.flag();
    let committed = state.commit_flag();
    assert!(!left.load(Ordering::Acquire));
    assert!(!committed.load(Ordering::Acquire));

    // Policy approval alone must not count as a committed backend document.
    left.store(true, Ordering::Release);
    assert!(left.load(Ordering::Acquire));
    assert!(!committed.load(Ordering::Acquire));

    committed.store(true, Ordering::Release);
    assert!(state.commit_flag().load(Ordering::Acquire));
  }

  #[test]
  fn macos_info_plist_allows_loopback_http_for_wkwebview() {
    // WKWebView enforces ATS, which since macOS 14 blocks plain HTTP to IP
    // literals (including 127.0.0.1). The Tauri CLI auto-merges
    // src-tauri/Info.plist into the bundled app on macOS, so it must carry
    // the loopback-only exception.
    let plist = include_str!("../Info.plist");
    assert!(plist.contains("<key>NSAppTransportSecurity</key>"));
    assert!(plist.contains("<key>NSAllowsLocalNetworking</key>"));
    assert!(plist.contains("<key>NSExceptionDomains</key>"));
    assert!(plist.contains("<key>127.0.0.1</key>"));
    assert!(plist.contains("<key>NSExceptionAllowsInsecureHTTPLoads</key>"));
    // Never weaken ATS for external hosts.
    assert!(!plist.contains("NSAllowsArbitraryLoads"));
  }

  #[test]
  fn wait_for_splash_exit_prefers_nav_flag_without_polling_webview_url() {
    let nav_flag = AtomicBool::new(true);
    let mut url_polls = 0;
    assert!(wait_for_splash_exit(
      Some(&nav_flag),
      || {
        url_polls += 1;
        false
      },
      std::time::Duration::from_millis(50),
      std::time::Duration::from_millis(5),
    ));
    assert_eq!(url_polls, 0);

    let pending = AtomicBool::new(false);
    let started = std::time::Instant::now();
    assert!(!wait_for_splash_exit(
      Some(&pending),
      || {
        url_polls += 1;
        true
      },
      std::time::Duration::from_millis(20),
      std::time::Duration::from_millis(5),
    ));
    assert_eq!(url_polls, 0);
    assert!(started.elapsed() < std::time::Duration::from_secs(1));

    // When no nav_flag is provided, falls back to the URL predicate.
    assert!(wait_for_splash_exit(
      None,
      || {
        url_polls += 1;
        url_polls >= 2
      },
      std::time::Duration::from_millis(100),
      std::time::Duration::from_millis(1),
    ));
    assert_eq!(url_polls, 2);
  }
}

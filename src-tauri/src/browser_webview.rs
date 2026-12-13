//! Native browser pane: Tauri child webviews (OpenCode-style embedded
//! browser) managed from the frontend BrowserPanel.
//!
//! On Windows each child webview is a WebView2 target in the app's shared
//! browser process. `init_cdp_env` launches that process with a loopback
//! remote-debugging port so the Node sidecar can attach agent-browser to the
//! exact page the user sees (`--cdp <port>` + `tab <targetId>` + `--pin-tab`).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, Url, WebviewUrl};

const LABEL_PREFIX: &str = "hermos-browser-";
const MAIN_WINDOW_LABEL: &str = "main";
const NAV_EVENT: &str = "hermos-browser-nav";
const POPUP_EVENT: &str = "hermos-browser-popup";

static CDP_PORT: OnceLock<Option<u16>> = OnceLock::new();

/// Live child-webview handles by label (Tauri exposes no public lookup for
/// child webviews; `add_child` returns the handle we keep here).
static WEBVIEWS: Mutex<Option<HashMap<String, tauri::Webview>>> = Mutex::new(None);

fn registry_get(label: &str) -> Option<tauri::Webview> {
  let guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard.as_ref().and_then(|map| map.get(label)).cloned()
}

fn registry_put(label: &str, webview: tauri::Webview) {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard
    .get_or_insert_with(HashMap::new)
    .insert(label.to_string(), webview);
}

fn registry_remove(label: &str) -> Option<tauri::Webview> {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard.as_mut().and_then(|map| map.remove(label))
}

const MAX_BROWSER_WEBVIEWS: usize = 64;

fn registry_len() -> usize {
  let guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard.as_ref().map_or(0, |map| map.len())
}

/// Drop handles whose webview no longer answers (destroyed by page/agent).
fn sweep_dead_webviews() {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  if let Some(map) = guard.as_mut() {
    map.retain(|_, webview| webview.url().is_ok());
  }
}

fn clamp_position(v: i32) -> i32 {
  v.clamp(-16384, 16384)
}

fn clamp_size(v: u32) -> u32 {
  v.clamp(1, 8192)
}

/// The loopback WebView2 remote-debugging port chosen at startup, if any.
pub(crate) fn cdp_port() -> Option<u16> {
  CDP_PORT.get().copied().flatten()
}

#[cfg(target_os = "windows")]
fn choose_free_port() -> Option<u16> {
  let listener = std::net::TcpListener::bind("127.0.0.1:0").ok()?;
  let port = listener.local_addr().ok()?.port();
  drop(listener);
  Some(port)
}

/// Pick a free loopback port and expose WebView2's CDP endpoint on it. Must
/// run before the first webview is created (the browser process reads
/// `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` once at launch). Windows-only:
/// WKWebView/WebKitGTK expose no CDP port, so other platforms report
/// `supported: false` and the panel keeps the screencast renderer.
///
/// Security tradeoff (accepted): CDP has no authentication, so any local
/// process that finds the ephemeral loopback port can drive every target —
/// the same exposure agent-browser's own CDP ports already create. The
/// address is pinned to 127.0.0.1 explicitly.
pub(crate) fn init_cdp_env() {
  #[cfg(target_os = "windows")]
  {
    let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    // Honor a pre-configured debugging port instead of appending a second
    // --remote-debugging-port flag with undefined precedence.
    let preconfigured = existing
      .split_whitespace()
      .find_map(|tok| tok.strip_prefix("--remote-debugging-port="))
      .and_then(|v| v.parse::<u16>().ok());
    let chosen = preconfigured.or_else(choose_free_port);
    if let Some(port) = chosen {
      if preconfigured.is_none() {
        let flag = format!("--remote-debugging-port={port} --remote-debugging-address=127.0.0.1");
        let combined = if existing.trim().is_empty() {
          flag
        } else {
          format!("{existing} {flag}")
        };
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", combined);
      }
      log::info!("WebView2 CDP loopback port {}", port);
    } else {
      log::warn!("No free loopback port for WebView2 CDP; native browser disabled");
    }
    let _ = CDP_PORT.set(chosen);
  }
  #[cfg(not(target_os = "windows"))]
  {
    let _ = CDP_PORT.set(None);
  }
}

/// Child-webview labels are frontend-derived from browser session keys; the
/// strict prefix + charset keeps these commands from ever addressing the
/// main window or another webview.
pub(crate) fn is_valid_browser_label(label: &str) -> bool {
  label.len() > LABEL_PREFIX.len()
    && label.len() <= 96
    && label.starts_with(LABEL_PREFIX)
    && label
      .chars()
      .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Navigation policy for browser-pane pages: ordinary web schemes only.
/// `file:` stays blocked (HermOS serves local previews over HTTP), as do
/// app-internal schemes.
pub(crate) fn should_allow_webview_navigation(url: &Url) -> bool {
  matches!(
    url.scheme(),
    "http" | "https" | "about" | "data" | "blob"
  )
}

#[derive(Clone, serde::Serialize)]
struct WebviewUrlPayload {
  label: String,
  url: String,
}

#[derive(Clone, serde::Serialize)]
pub(crate) struct NativeCapabilities {
  supported: bool,
  #[serde(rename = "cdpPort")]
  cdp_port: Option<u16>,
}

#[tauri::command]
pub(crate) fn browser_native_capabilities() -> NativeCapabilities {
  let port = cdp_port();
  NativeCapabilities {
    supported: port.is_some(),
    cdp_port: port,
  }
}

fn main_window(app: &tauri::AppHandle) -> Result<tauri::Window, String> {
  app
    .get_window(MAIN_WINDOW_LABEL)
    .ok_or_else(|| "Main window not found.".to_string())
}

fn browser_webview(label: &str) -> Result<tauri::Webview, String> {
  if !is_valid_browser_label(label) {
    return Err("Invalid browser webview label.".to_string());
  }
  registry_get(label).ok_or_else(|| "Browser webview not found.".to_string())
}

/// Create the child webview for a browser session (no-op if it already
/// exists; returns whether it was created). Starts hidden — the panel shows
/// it via `browser_webview_set_bounds` once layout is known.
/// Async: `add_child` blocks on a main-thread round-trip and must not run
/// inside a synchronous command on Windows (documented deadlock case).
#[tauri::command]
pub(crate) async fn browser_webview_create(
  app: tauri::AppHandle,
  label: String,
  url: String,
  x: i32,
  y: i32,
  w: u32,
  h: u32,
) -> Result<bool, String> {
  #[cfg(any(target_os = "android", target_os = "ios"))]
  {
    let _ = (&app, &label, &url, x, y, w, h);
    return Err("Native browser pane is desktop-only.".to_string());
  }
  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  {
    create_browser_webview_inner(app, label, url, x, y, w, h)
  }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn create_browser_webview_inner(
  app: tauri::AppHandle,
  label: String,
  url: String,
  x: i32,
  y: i32,
  w: u32,
  h: u32,
) -> Result<bool, String> {
  sweep_dead_webviews();
  if registry_len() >= MAX_BROWSER_WEBVIEWS {
    return Err("Too many browser panes open.".to_string());
  }
  let x = clamp_position(x);
  let y = clamp_position(y);
  let w = clamp_size(w);
  let h = clamp_size(h);
  if !is_valid_browser_label(&label) {
    return Err("Invalid browser webview label.".to_string());
  }
  if let Some(existing) = registry_get(&label) {
    if existing.url().is_ok() {
      return Ok(false);
    }
    // Stale handle (page destroyed the webview): evict and recreate below.
    registry_remove(&label);
  }
  let parsed = Url::parse(&url).map_err(|e| format!("Invalid URL: {e}"))?;
  if !should_allow_webview_navigation(&parsed) {
    return Err("URL scheme not allowed in browser pane.".to_string());
  }

  let nav_app = app.clone();
  let nav_label = label.clone();
  let popup_app = app.clone();
  let popup_label = label.clone();

  let builder = tauri::WebviewBuilder::new(&label, WebviewUrl::External(parsed))
    .on_navigation(move |url| {
      let allowed = should_allow_webview_navigation(url);
      if allowed {
        let _ = nav_app.emit(
          NAV_EVENT,
          WebviewUrlPayload {
            label: nav_label.clone(),
            url: url.to_string(),
          },
        );
      }
      allowed
    })
    .on_new_window(move |url, _features| {
      // Popups (target=_blank, window.open, middle-click) become new dock
      // tabs via the panel listener instead of unmanaged windows. Blank
      // JS-opened windows have no URL to open yet and stay blocked.
      if should_allow_webview_navigation(&url) && !url.as_str().starts_with("about:blank") {
        let _ = popup_app.emit(
          POPUP_EVENT,
          WebviewUrlPayload {
            label: popup_label.clone(),
            url: url.to_string(),
          },
        );
      }
      tauri::webview::NewWindowResponse::Deny
    });

  let webview = main_window(&app)?
    .add_child(
      builder,
      PhysicalPosition::new(x, y),
      PhysicalSize::new(w.max(1), h.max(1)),
    )
    .map_err(|e| e.to_string())?;
  registry_put(&label, webview.clone());
  let _ = webview.hide();
  log::info!("Created native browser webview {label}");
  Ok(true)
}

/// Position/resize/show/hide a browser webview. Coordinates are physical
/// pixels relative to the main window's content area (the panel converts
/// from CSS pixels using the window scale factor).
#[tauri::command]
pub(crate) fn browser_webview_set_bounds(
  label: String,
  x: i32,
  y: i32,
  w: u32,
  h: u32,
  visible: bool,
) -> Result<(), String> {
  let webview = browser_webview(&label)?;
  if !visible || w == 0 || h == 0 {
    let _ = webview.hide();
    return Ok(());
  }
  webview
    .set_size(PhysicalSize::new(clamp_size(w), clamp_size(h)))
    .map_err(|e| e.to_string())?;
  webview
    .set_position(PhysicalPosition::new(clamp_position(x), clamp_position(y)))
    .map_err(|e| e.to_string())?;
  webview.show().map_err(|e| e.to_string())?;
  Ok(())
}

#[tauri::command]
pub(crate) fn browser_webview_navigate(label: String, url: String) -> Result<(), String> {
  let webview = browser_webview(&label)?;
  let parsed = Url::parse(&url).map_err(|e| format!("Invalid URL: {e}"))?;
  if !should_allow_webview_navigation(&parsed) {
    return Err("URL scheme not allowed in browser pane.".to_string());
  }
  webview.navigate(parsed).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn browser_webview_focus(label: String) -> Result<(), String> {
  browser_webview(&label)?
    .set_focus()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn browser_webview_close(label: String) -> Result<(), String> {
  if !is_valid_browser_label(&label) {
    return Err("Invalid browser webview label.".to_string());
  }
  if let Some(webview) = registry_remove(&label) {
    webview.close().map_err(|e| e.to_string())?;
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn browser_labels_require_prefix_and_safe_charset() {
    assert!(is_valid_browser_label("hermos-browser-user_conv_1"));
    assert!(is_valid_browser_label("hermos-browser-a"));
    assert!(!is_valid_browser_label("main"));
    assert!(!is_valid_browser_label("hermos-browser-"));
    assert!(!is_valid_browser_label("hermos-browser-a b"));
    assert!(!is_valid_browser_label("hermos-browser-a/b"));
    assert!(!is_valid_browser_label("hermos-browser-a.b"));
    assert!(!is_valid_browser_label(&format!(
      "hermos-browser-{}",
      "a".repeat(100)
    )));
  }

  #[test]
  fn browser_navigation_allows_web_schemes_only() {
    for ok in [
      "https://example.com/",
      "http://localhost:3000/x",
      "about:blank",
      "data:text/html,<h1>x</h1>",
      "blob:http://localhost:3000/abc",
    ] {
      let url: Url = ok.parse().unwrap();
      assert!(should_allow_webview_navigation(&url), "allow {ok}");
    }
    for blocked in [
      "file:///etc/passwd",
      "tauri://localhost/splash.html",
      "javascript:alert(1)",
      "ms-browser-extension://x/",
    ] {
      let url: Url = blocked.parse().unwrap();
      assert!(!should_allow_webview_navigation(&url), "block {blocked}");
    }
  }
}

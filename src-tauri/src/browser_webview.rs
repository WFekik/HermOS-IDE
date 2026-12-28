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
/// child webviews; `add_child` returns the handle we keep here). The bool
/// tracks last-known visibility so showing one pane hides all others —
/// overlapping panes must be impossible regardless of frontend races. The
/// optional usize is the raw child HWND (Windows), resolved lazily on
/// first clip so regions apply without a per-invoke event-loop dispatch.
/// Tuple: (webview, visible, raw HWND, last-applied clip signature).
/// The signature lets set_bounds skip redundant SetWindowRgn calls —
/// re-applying regions to a long-lived window is itself a black-surface
/// risk, so the region is only touched when clips/geometry change.
static WEBVIEWS: Mutex<
  Option<HashMap<String, (tauri::Webview, bool, Option<usize>, Option<String>, bool)>>,
> = Mutex::new(None);

fn registry_get(label: &str) -> Option<tauri::Webview> {
  let guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard.as_ref().and_then(|map| map.get(label)).map(|(wv, _, _, _, _)| wv.clone())
}

fn registry_put(label: &str, webview: tauri::Webview) {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard
    .get_or_insert_with(HashMap::new)
    .insert(label.to_string(), (webview, false, None, None, true));
}

fn registry_remove(label: &str) -> Option<tauri::Webview> {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard
    .as_mut()
    .and_then(|map| map.remove(label))
    .map(|(wv, _, _, _, _)| wv)
}

fn registry_is_visible(label: &str) -> bool {
  let guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard
    .as_ref()
    .and_then(|map| map.get(label))
    .map_or(false, |(_, visible, _, _, _)| *visible)
}

fn registry_get_clip_sig(label: &str) -> Option<String> {
  let guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard
    .as_ref()
    .and_then(|map| map.get(label))
    .and_then(|(_, _, _, sig, _)| sig.clone())
}

fn registry_set_clip_sig(label: &str, sig: String) {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  if let Some(map) = guard.as_mut() {
    if let Some(entry) = map.get_mut(label) {
      entry.3 = Some(sig);
    }
  }
}

#[cfg(windows)]
fn registry_get_interactive(label: &str) -> bool {
  let guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard
    .as_ref()
    .and_then(|map| map.get(label))
    .map_or(true, |(_, _, _, _, interactive)| *interactive)
}

#[cfg(windows)]
fn registry_set_interactive(label: &str, interactive: bool) {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  if let Some(map) = guard.as_mut() {
    if let Some(entry) = map.get_mut(label) {
      entry.4 = interactive;
    }
  }
}

#[cfg(windows)]
fn registry_get_hwnd(label: &str) -> Option<usize> {
  let guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard
    .as_ref()
    .and_then(|map| map.get(label))
    .and_then(|(_, _, hwnd, _, _)| *hwnd)
}

#[cfg(windows)]
fn registry_set_hwnd(label: &str, raw: usize) {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  if let Some(map) = guard.as_mut() {
    if let Some(entry) = map.get_mut(label) {
      entry.2 = Some(raw);
    }
  }
}

/// Resolve a child webview's host HWND by enumerating the main window's
/// children for the one at our pane bounds. Direct Win32 on the command
/// thread — no event-loop dispatch while the child is still coming up
/// (with_webview round-trips there raced creation and blacked the app).
#[cfg(windows)]
fn resolve_webview_hwnd(
  webview: &tauri::Webview,
  cx: i32,
  cy: i32,
  cw: i32,
  ch: i32,
) -> Option<usize> {
  use windows::core::BOOL;
  use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
  use windows::Win32::Graphics::Gdi::ClientToScreen;
  use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetWindowRect};

  struct Ctx {
    expect: RECT,
    found: usize,
  }
  unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = unsafe { &mut *(lparam.0 as *mut Ctx) };
    let mut rect = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok()
      && rect.left == ctx.expect.left
      && rect.top == ctx.expect.top
      && rect.right == ctx.expect.right
      && rect.bottom == ctx.expect.bottom
    {
      ctx.found = hwnd.0 as usize;
      return BOOL(0);
    }
    BOOL(1)
  }

  let main_raw = webview.window().hwnd().ok()?;
  let main_hwnd = HWND(main_raw.0 as *mut std::ffi::c_void);
  let mut pt_tl = POINT { x: cx, y: cy };
  let mut pt_br = POINT {
    x: cx + cw,
    y: cy + ch,
  };
  unsafe {
    if !ClientToScreen(main_hwnd, &mut pt_tl).as_bool()
      || !ClientToScreen(main_hwnd, &mut pt_br).as_bool()
    {
      return None;
    }
  }
  let mut ctx = Ctx {
    expect: RECT {
      left: pt_tl.x,
      top: pt_tl.y,
      right: pt_br.x,
      bottom: pt_br.y,
    },
    found: 0,
  };
  let _ = unsafe {
    EnumChildWindows(
      Some(main_hwnd),
      Some(enum_cb),
      LPARAM(&mut ctx as *mut Ctx as isize),
    )
  };
  if ctx.found != 0 {
    Some(ctx.found)
  } else {
    None
  }
}

fn registry_set_visible(label: &str, visible: bool) {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  if let Some(map) = guard.as_mut() {
    if let Some(entry) = map.get_mut(label) {
      entry.1 = visible;
    }
  }
}

/// Handles of every other pane currently marked visible (lock released
/// before the caller hides them).
fn registry_other_visible(except_label: &str) -> Vec<tauri::Webview> {
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  match guard.as_mut() {
    Some(map) => {
      let mut others = Vec::new();
      for (label, (webview, visible, _, _, _)) in map.iter_mut() {
        if label != except_label && *visible {
          *visible = false;
          others.push(webview.clone());
        }
      }
      others
    }
    None => Vec::new(),
  }
}

const MAX_BROWSER_WEBVIEWS: usize = 64;

fn registry_len() -> usize {
  let guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  guard.as_ref().map_or(0, |map| map.len())
}

/// Drop handles whose webview no longer answers (destroyed by page/agent).
/// `url()` is a blocking main-thread round-trip: probe AFTER dropping the
/// registry lock, or a main-thread command waiting on the lock deadlocks
/// the reply (whole-window black, processes alive).
fn sweep_dead_webviews() {
  let snapshot: Vec<(String, tauri::Webview)> = {
    let guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_ref() {
      Some(map) => map
        .iter()
        .map(|(label, (webview, _, _, _, _))| (label.clone(), webview.clone()))
        .collect(),
      None => Vec::new(),
    }
  };
  let dead: Vec<String> = snapshot
    .into_iter()
    .filter(|(_, webview)| webview.url().is_err())
    .map(|(label, _)| label)
    .collect();
  if dead.is_empty() {
    return;
  }
  let mut guard = WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner());
  if let Some(map) = guard.as_mut() {
    for label in &dead {
      map.remove(label);
    }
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

/// Only the shell webview may drive pane lifecycle commands. Child panes
/// share the main window's ACL by window label, so without this check a
/// page inside a pane (e.g. a loopback dev server) could invoke them.
fn ensure_shell_webview(webview: &tauri::Webview) -> Result<(), String> {
  if webview.label() == MAIN_WINDOW_LABEL {
    Ok(())
  } else {
    Err("Forbidden webview.".to_string())
  }
}

#[tauri::command]
pub(crate) async fn browser_native_capabilities(
  webview: tauri::Webview,
) -> Result<NativeCapabilities, String> {
  ensure_shell_webview(&webview)?;
  let port = cdp_port();
  Ok(NativeCapabilities {
    supported: port.is_some(),
    cdp_port: port,
  })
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
  webview: tauri::Webview,
  app: tauri::AppHandle,
  label: String,
  url: String,
  x: i32,
  y: i32,
  w: u32,
  h: u32,
) -> Result<bool, String> {
  ensure_shell_webview(&webview)?;
  #[cfg(any(target_os = "android", target_os = "ios"))]
  {
    let _ = (&app, &label, &url, x, y, w, h);
    return Err("Native browser pane is desktop-only.".to_string());
  }
  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  {
    // Sweep OUTSIDE CREATE_LOCK: its url() probes block on main-thread
    // round-trips; holding the create lock across them stalls creation
    // serialization behind a main thread that may be waiting on us.
    sweep_dead_webviews();
    create_browser_webview_inner(app, label, url, x, y, w, h)
  }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
/// Serializes concurrent `add_child` calls: parallel pane creation from
/// multiple panel lifecycles races WebView2 controller creation on the
/// main thread and can crash the shared GPU process.
static CREATE_LOCK: Mutex<()> = Mutex::new(());

fn create_browser_webview_inner(
  app: tauri::AppHandle,
  label: String,
  url: String,
  x: i32,
  y: i32,
  w: u32,
  h: u32,
) -> Result<bool, String> {
  let _create_guard = CREATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
    // Panes must not expose the Tauri IPC bridge to page JS: the shell's
    // window-scoped ACL would otherwise be reachable from pane pages
    // served on loopback origins. CDP attach (agent) is unaffected.
    .initialization_script(
      // Permanent re-kill interval: a time-boxed cutoff silently eroded the
      // defense after 10s (a page that stashed the reference kept it forever).
      // The interval dies with the document on navigation.
      "(()=>{const kill=()=>{try{delete window.__TAURI_INTERNALS__;}catch(e){}try{window.__TAURI_INTERNALS__=undefined;}catch(e){}try{window.ipc=undefined;}catch(e){}};kill();setInterval(kill,50);})()",
    )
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
  // Hide before returning: the frontend awaits create before binding and
  // showing, and async commands enqueue in that order — the old race (hide
  // landing after an inline main-thread show) cannot recur. set_bounds
  // also shows unconditionally, self-healing any residual ordering issue.
  let _ = webview.hide();
  log::info!("Created native browser webview {label}");
  Ok(true)
}

/// Physical-pixel rectangle (main-window content coords) where a DOM
/// overlay sits above the pane: the pane's window region is clipped around
/// these holes so the overlay paints and receives clicks above the page
/// while the pane itself stays put at full size.
#[derive(serde::Deserialize)]
pub(crate) struct BrowserClipRect {
  x: i32,
  y: i32,
  w: u32,
  h: u32,
}

/// Apply the pane window region: full rect minus overlay holes (child
/// coords). Best-effort — on failure the pane simply paints over overlays.
#[cfg(windows)]
fn apply_pane_clip(raw_hwnd: usize, origin_x: i32, origin_y: i32, w: i32, h: i32, clips: &[BrowserClipRect]) {
  use windows::Win32::Graphics::Gdi::{
    CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, RGN_DIFF, RGN_ERROR, RGN_OR, HRGN,
  };

  let hwnd = windows::Win32::Foundation::HWND(raw_hwnd as *mut std::ffi::c_void);
  unsafe {
    let full = CreateRectRgn(0, 0, w, h);
    if full.0.is_null() {
      return;
    }
    let mut region: HRGN = full;
    if !clips.is_empty() {
      let mut holes = CreateRectRgn(0, 0, 0, 0);
      for clip in clips {
        if clip.w == 0 || clip.h == 0 {
          continue;
        }
        let hole = CreateRectRgn(
          clip.x - origin_x,
          clip.y - origin_y,
          clip.x - origin_x + clip.w as i32,
          clip.y - origin_y + clip.h as i32,
        );
        if hole.0.is_null() {
          continue;
        }
        let merged = CreateRectRgn(0, 0, 0, 0);
        if CombineRgn(Some(merged), Some(holes), Some(hole), RGN_OR) != RGN_ERROR {
          let _ = DeleteObject(holes.into());
          holes = merged;
        } else {
          let _ = DeleteObject(merged.into());
        }
        let _ = DeleteObject(hole.into());
      }
      let clipped = CreateRectRgn(0, 0, 0, 0);
      if CombineRgn(Some(clipped), Some(full), Some(holes), RGN_DIFF) != RGN_ERROR {
        region = clipped;
        let _ = DeleteObject(full.into());
      } else {
        let _ = DeleteObject(clipped.into());
      }
      let _ = DeleteObject(holes.into());
    }
    if SetWindowRgn(hwnd, Some(region), true) == 0 {
      // Failure: system did not take ownership; avoid leaking the handle.
      let _ = DeleteObject(region.into());
      log::warn!("Failed to apply browser pane clip region");
    }
  }
}

#[cfg(windows)]
fn apply_pane_interactive(raw_hwnd: usize, interactive: bool) {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, SetWindowLongPtrW, GWL_STYLE, WS_DISABLED,
  };
  let hwnd = HWND(raw_hwnd as *mut std::ffi::c_void);
  unsafe {
    let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    let disabled_bit = WS_DISABLED.0 as isize;
    let next = if interactive {
      style & !disabled_bit
    } else {
      style | disabled_bit
    };
    if next != style {
      SetWindowLongPtrW(hwnd, GWL_STYLE, next);
    }
  }
}

/// Position/resize/show/hide a browser webview. Coordinates are physical
/// pixels relative to the main window's content area (the panel converts
/// from CSS pixels using the window scale factor). `clips` are physical
/// overlay rectangles the pane must stay clear of (window-region holes).
/// Async: sync commands run on the main thread in Tauri v2, where wry
/// setters execute inline/nested in the IPC callback (reentrancy/deadlock
/// class, tauri#12521 / wry#1665). Async commands queue ordered messages
/// to the event loop instead.
#[tauri::command]
pub(crate) async fn browser_webview_set_bounds(
  caller: tauri::Webview,
  label: String,
  x: i32,
  y: i32,
  w: u32,
  h: u32,
  visible: bool,
  clips: Vec<BrowserClipRect>,
  interactive: Option<bool>,
) -> Result<(), String> {
  ensure_shell_webview(&caller)?;
  let webview = browser_webview(&label)?;
  if !visible || w == 0 || h == 0 {
    if registry_is_visible(&label) {
      let _ = webview.hide();
      registry_set_visible(&label, false);
    }
    return Ok(());
  }
  let (cw, ch) = (clamp_size(w), clamp_size(h));
  let (cx, cy) = (clamp_position(x), clamp_position(y));
  // One atomic bounds message instead of separate size+position setters.
  webview
    .set_bounds(tauri::Rect {
      position: tauri::Position::Physical(PhysicalPosition::new(cx, cy)),
      size: tauri::Size::Physical(PhysicalSize::new(cw, ch)),
    })
    .map_err(|e| e.to_string())?;
  #[cfg(windows)]
  {
    // Only touch the window region when clips/geometry actually changed;
    // re-applying regions to a long-lived window can black its surface.
    let mut sig = format!("{cx},{cy},{cw},{ch}");
    for clip in &clips {
      sig.push_str(&format!(";{},{},{},{}", clip.x, clip.y, clip.w, clip.h));
    }
    if registry_get_clip_sig(&label).as_deref() != Some(sig.as_str()) {
      let raw = registry_get_hwnd(&label).or_else(|| {
        resolve_webview_hwnd(&webview, cx, cy, cw as i32, ch as i32).map(|raw| {
          registry_set_hwnd(&label, raw);
          raw
        })
      });
      if let Some(raw) = raw {
        apply_pane_clip(raw, cx, cy, cw as i32, ch as i32, &clips);
      }
      registry_set_clip_sig(&label, sig);
    }
    let want_interactive = interactive.unwrap_or(true);
    if registry_get_interactive(&label) != want_interactive {
      let raw = registry_get_hwnd(&label).or_else(|| {
        resolve_webview_hwnd(&webview, cx, cy, cw as i32, ch as i32).map(|raw| {
          registry_set_hwnd(&label, raw);
          raw
        })
      });
      if let Some(raw) = raw {
        apply_pane_interactive(raw, want_interactive);
        registry_set_interactive(&label, want_interactive);
      }
    }
  }
  #[cfg(not(windows))]
  let _ = interactive;
  // Single-visible invariant: showing this pane hides every other pane
  // first, so stale panes can never overlap the active one.
  for other in registry_other_visible(&label) {
    let _ = other.hide();
  }
  // Show unconditionally (idempotent): gating show() on the registry bool
  // wedges the pane hidden forever if any out-of-band hide lands after a
  // show the bool already recorded (black pane, invokes still succeed).
  webview.show().map_err(|e| e.to_string())?;
  registry_set_visible(&label, true);
  Ok(())
}

#[tauri::command]
pub(crate) async fn browser_webview_navigate(
  caller: tauri::Webview,
  label: String,
  url: String,
) -> Result<(), String> {
  ensure_shell_webview(&caller)?;
  let webview = browser_webview(&label)?;
  let parsed = Url::parse(&url).map_err(|e| format!("Invalid URL: {e}"))?;
  if !should_allow_webview_navigation(&parsed) {
    return Err("URL scheme not allowed in browser pane.".to_string());
  }
  webview.navigate(parsed).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn browser_webview_focus(caller: tauri::Webview, label: String) -> Result<(), String> {
  ensure_shell_webview(&caller)?;
  browser_webview(&label)?
    .set_focus()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn browser_webview_close(caller: tauri::Webview, label: String) -> Result<(), String> {
  ensure_shell_webview(&caller)?;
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

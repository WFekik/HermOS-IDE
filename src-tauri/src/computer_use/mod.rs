pub mod session;
#[cfg(target_os = "windows")]
mod windows_native;

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{Emitter, LogicalSize, Manager, PhysicalPosition, Size, State, WebviewUrl, WebviewWindowBuilder};

pub use session::{
  ComputerAction, ComputerActionResult, ComputerCapabilities, ComputerFrame, ComputerPermissions,
  ComputerSessionCore, ComputerSessionMode, ComputerSessionPhase, ComputerSessionSnapshot,
  ComputerWindowInfo,
};

#[derive(Default)]
pub struct ComputerUseState(pub Mutex<ComputerSessionCore>);

fn now_ms() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0)
}

#[tauri::command]
pub fn computer_get_capabilities() -> ComputerCapabilities {
  #[cfg(target_os = "windows")]
  {
    ComputerCapabilities {
      supported: true,
      os: "windows".to_string(),
      backend: "Win32 GDI + SendInput + EnumWindows".to_string(),
      screen_capture_supported: true,
      input_injection_supported: true,
      window_list_supported: true,
      a11y_supported: false,
      virtual_cursor_supported: false,
      override_shortcut: "Esc Esc".to_string(),
      permissions: ComputerPermissions {
        screen: true,
        accessibility: false,
        input: true,
      },
    }
  }
  #[cfg(target_os = "macos")]
  {
    ComputerCapabilities {
      supported: false,
      os: "macos".to_string(),
      backend: "ScreenCaptureKit + CGEvent (planned)".to_string(),
      screen_capture_supported: false,
      input_injection_supported: false,
      window_list_supported: false,
      a11y_supported: false,
      virtual_cursor_supported: false,
      override_shortcut: "Esc Esc".to_string(),
      permissions: ComputerPermissions {
        screen: false,
        accessibility: false,
        input: false,
      },
    }
  }
  #[cfg(target_os = "linux")]
  {
    ComputerCapabilities {
      supported: false,
      os: "linux".to_string(),
      backend: "PipeWire / XDG Portal (planned)".to_string(),
      screen_capture_supported: false,
      input_injection_supported: false,
      window_list_supported: false,
      a11y_supported: false,
      virtual_cursor_supported: false,
      override_shortcut: "Esc Esc".to_string(),
      permissions: ComputerPermissions {
        screen: false,
        accessibility: false,
        input: false,
      },
    }
  }
  #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
  {
    ComputerCapabilities {
      supported: false,
      os: std::env::consts::OS.to_string(),
      backend: "Unsupported OS".to_string(),
      screen_capture_supported: false,
      input_injection_supported: false,
      window_list_supported: false,
      a11y_supported: false,
      virtual_cursor_supported: false,
      override_shortcut: "Esc Esc".to_string(),
      permissions: ComputerPermissions {
        screen: false,
        accessibility: false,
        input: false,
      },
    }
  }
}

#[tauri::command]
pub fn computer_get_session(state: State<'_, ComputerUseState>) -> ComputerSessionSnapshot {
  let core = state.0.lock().unwrap_or_else(|e| e.into_inner());
  core.snapshot()
}

#[tauri::command]
pub fn computer_start_session(
  state: State<'_, ComputerUseState>,
  mode: Option<ComputerSessionMode>,
) -> ComputerSessionSnapshot {
  #[cfg(target_os = "windows")]
  windows_native::drain_escape_key();
  let mut core = state.0.lock().unwrap_or_else(|e| e.into_inner());
  core.start(mode.unwrap_or(ComputerSessionMode::Observe))
}

#[tauri::command]
pub fn computer_pause_session(
  state: State<'_, ComputerUseState>,
  reason: Option<String>,
) -> ComputerSessionSnapshot {
  let mut core = state.0.lock().unwrap_or_else(|e| e.into_inner());
  core.pause(reason.unwrap_or_else(|| "Paused by user.".to_string()))
}

#[tauri::command]
pub fn computer_stop_session(state: State<'_, ComputerUseState>) -> ComputerSessionSnapshot {
  let mut core = state.0.lock().unwrap_or_else(|e| e.into_inner());
  core.stop()
}

#[tauri::command]
pub async fn computer_list_windows() -> Result<Vec<ComputerWindowInfo>, String> {
  #[cfg(target_os = "windows")]
  {
    tauri::async_runtime::spawn_blocking(windows_native::list_windows)
      .await
      .map_err(|e| format!("Window list task failed: {e}"))?
  }
  #[cfg(not(target_os = "windows"))]
  {
    Err("Native window enumeration is currently implemented on Windows only.".to_string())
  }
}

#[tauri::command]
pub async fn computer_capture_frame(
  state: State<'_, ComputerUseState>,
  max_width: Option<u32>,
) -> Result<ComputerFrame, String> {
  #[cfg(target_os = "windows")]
  {
    // Capture + PNG encode off the UI main thread so the IDE stays responsive.
    let frame = tauri::async_runtime::spawn_blocking(move || windows_native::capture_frame(max_width))
      .await
      .map_err(|e| format!("Capture task failed: {e}"))??;
    let mut core = state.0.lock().unwrap_or_else(|e| e.into_inner());
    core.record_frame(frame.active_window.clone());
    Ok(frame)
  }
  #[cfg(not(target_os = "windows"))]
  {
    let _ = (state, max_width);
    Err("Native screen capture is currently implemented on Windows only.".to_string())
  }
}

#[tauri::command]
pub fn computer_execute_action(
  state: State<'_, ComputerUseState>,
  action: ComputerAction,
) -> ComputerActionResult {
  let mut core = state.0.lock().unwrap_or_else(|e| e.into_inner());

  if let Err(err) = core.ensure_can_act() {
    return ComputerActionResult {
      ok: false,
      action: "blocked".to_string(),
      error: Some(err),
      paused_by_user: core.phase == ComputerSessionPhase::PausedByUser,
      session: core.snapshot(),
    };
  }

  #[cfg(target_os = "windows")]
  {
    if windows_native::is_escape_pressed() && core.register_esc_tap(now_ms()) {
      return ComputerActionResult {
        ok: false,
        action: "override_stop".to_string(),
        error: Some("Stopped via Esc Esc override.".to_string()),
        paused_by_user: true,
        session: core.snapshot(),
      };
    }

    if let Ok(cursor) = windows_native::get_cursor_pos() {
      if core.check_mouse_override(cursor) {
        return ComputerActionResult {
          ok: false,
          action: "override_pause".to_string(),
          error: core.paused_reason.clone(),
          paused_by_user: true,
          session: core.snapshot(),
        };
      }
    }

    core.phase = ComputerSessionPhase::Acting;
    match windows_native::execute_action(&action) {
      Ok((label, placed_cursor)) => {
        core.action_count = core.action_count.saturating_add(1);
        core.last_action = Some(label.clone());
        if placed_cursor.is_some() {
          core.last_agent_cursor = placed_cursor;
        }
        core.active_window = windows_native::active_window_title();
        core.phase = ComputerSessionPhase::Observing;
        ComputerActionResult {
          ok: true,
          action: label,
          error: None,
          paused_by_user: false,
          session: core.snapshot(),
        }
      }
      Err(err) => {
        core.phase = ComputerSessionPhase::Observing;
        ComputerActionResult {
          ok: false,
          action: "failed".to_string(),
          error: Some(err),
          paused_by_user: false,
          session: core.snapshot(),
        }
      }
    }
  }
  #[cfg(not(target_os = "windows"))]
  {
    let _ = (action, now_ms());
    ComputerActionResult {
      ok: false,
      action: "unsupported".to_string(),
      error: Some("Native input injection is currently implemented on Windows only.".to_string()),
      paused_by_user: false,
      session: core.snapshot(),
    }
  }
}

const MINI_BAR_LABEL: &str = "computer-bar";
const MINI_BAR_WIDTH: f64 = 440.0;
const MINI_BAR_HEIGHT: f64 = 72.0;
const MINI_BAR_MAX_HEIGHT: f64 = 460.0;

pub fn is_session_active(app: &tauri::AppHandle) -> bool {
  app
    .try_state::<ComputerUseState>()
    .map(|state| {
      let core = state.0.lock().unwrap_or_else(|e| e.into_inner());
      matches!(
        core.phase,
        ComputerSessionPhase::Observing
          | ComputerSessionPhase::Acting
          | ComputerSessionPhase::PausedByUser
      )
    })
    .unwrap_or(false)
}

pub fn close_floating_bar(app: &tauri::AppHandle) {
  if let Some(mini) = app.get_webview_window(MINI_BAR_LABEL) {
    let _ = mini.close();
  }
}

pub fn show_floating_bar(app: &tauri::AppHandle, minimize_main: bool) -> Result<(), String> {
  let backend_url = app
    .try_state::<crate::SplashBackendUrl>()
    .and_then(|s| s.0.lock().unwrap_or_else(|e| e.into_inner()).clone())
    .ok_or_else(|| "Backend URL is not ready yet.".to_string())?;
  let target_url: tauri::Url = format!(
    "{}/?mini=computer-bar&v={}",
    backend_url.trim_end_matches('/'),
    env!("CARGO_PKG_VERSION")
  )
  .parse()
  .map_err(|e| format!("Invalid mini bar URL: {e}"))?;

  let mini_win = if let Some(existing) = app.get_webview_window(MINI_BAR_LABEL) {
    let _ = existing.show();
    let _ = existing.unminimize();
    existing
  } else {
    let win = WebviewWindowBuilder::new(app, MINI_BAR_LABEL, WebviewUrl::External(target_url))
      .title("HermOS Computer Bar")
      .inner_size(MINI_BAR_WIDTH, MINI_BAR_HEIGHT)
      .resizable(false)
      .decorations(false)
      .transparent(true)
      .always_on_top(true)
      .skip_taskbar(true)
      .shadow(false)
      .visible_on_all_workspaces(true)
      .build()
      .map_err(|e| format!("Failed to open floating bar: {e}"))?;

    if let Ok(Some(monitor)) = win.primary_monitor() {
      let scale = monitor.scale_factor();
      let size = monitor.size();
      let pos = monitor.position();
      let w_px = (MINI_BAR_WIDTH * scale) as i32;
      let margin_px = (16.0 * scale) as i32;
      let x = pos.x + size.width as i32 - w_px - margin_px;
      let y = pos.y + margin_px;
      let _ = win.set_position(PhysicalPosition::new(x, y));
    }
    win
  };

  if minimize_main {
    if let Some(main_win) = app.get_webview_window("main") {
      let _ = main_win.minimize();
    }
  }

  // Re-assert topmost after minimizing main so Windows keeps the pill above all apps.
  let _ = mini_win.set_always_on_top(true);
  let _ = mini_win.set_focus();
  Ok(())
}

/// Creates/shows the always-on-top transparent expanding HermOS logo pill and
/// minimizes the main IDE window so users can steer the agent over any app.
#[tauri::command]
pub fn computer_open_floating_bar(app: tauri::AppHandle) -> Result<(), String> {
  show_floating_bar(&app, true)
}

/// Resizes the floating mini bar vertically while preserving its top edge
/// so permission and question cards expand downward below the top-right pill.
#[tauri::command]
pub fn computer_resize_floating_bar(app: tauri::AppHandle, height: f64) -> Result<(), String> {
  let Some(win) = app.get_webview_window(MINI_BAR_LABEL) else {
    return Ok(());
  };
  let clamped_h = height.clamp(MINI_BAR_HEIGHT, MINI_BAR_MAX_HEIGHT).round();
  let scale = win.scale_factor().unwrap_or(1.0);
  let old_pos = win.outer_position().ok();

  win
    .set_size(Size::Logical(LogicalSize::new(MINI_BAR_WIDTH, clamped_h)))
    .map_err(|e| format!("Failed to resize floating bar: {e}"))?;

  if let Some(pos) = old_pos {
    if let Ok(Some(monitor)) = win.current_monitor().or_else(|_| win.primary_monitor()) {
      let max_y = monitor.position().y + monitor.size().height as i32 - (clamped_h * scale).round() as i32 - (8.0 * scale) as i32;
      let clamped_y = pos.y.min(max_y).max(monitor.position().y);
      if clamped_y != pos.y {
        let _ = win.set_position(PhysicalPosition::new(pos.x, clamped_y));
      }
    }
  }
  Ok(())
}

/// Closes the floating mini bar and restores + focuses the main IDE window.
#[tauri::command]
pub fn computer_restore_main(app: tauri::AppHandle) -> Result<(), String> {
  if let Some(mini) = app.get_webview_window(MINI_BAR_LABEL) {
    let _ = mini.close();
  }
  if let Some(main_win) = app.get_webview_window("main") {
    let _ = main_win.unminimize();
    let _ = main_win.show();
    let _ = main_win.set_focus();
  }
  Ok(())
}

/// Forwards a prompt from the floating mini bar straight to the main agent chat.
#[tauri::command]
pub fn computer_send_mini_prompt(app: tauri::AppHandle, text: String) -> Result<(), String> {
  let trimmed = text.trim();
  if trimmed.is_empty() {
    return Ok(());
  }
  if trimmed.chars().count() > 4000 {
    return Err("Prompt exceeds 4000 character limit.".to_string());
  }
  app
    .emit_to("main", "hermos:computer-prompt", serde_json::json!({ "text": trimmed }))
    .map_err(|e| format!("Failed to forward prompt: {e}"))
}

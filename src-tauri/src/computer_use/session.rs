use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputerSessionMode {
  Observe,
  Ask,
  Autonomous,
}

impl Default for ComputerSessionMode {
  fn default() -> Self {
    Self::Observe
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputerSessionPhase {
  Idle,
  Observing,
  Acting,
  PausedByUser,
  Stopped,
}

impl Default for ComputerSessionPhase {
  fn default() -> Self {
    Self::Idle
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenRect {
  pub x: i32,
  pub y: i32,
  pub width: i32,
  pub height: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Point {
  pub x: i32,
  pub y: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerWindowInfo {
  pub id: u64,
  pub title: String,
  pub bounds: ScreenRect,
  pub focused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerPermissions {
  pub screen: bool,
  pub accessibility: bool,
  pub input: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerCapabilities {
  pub supported: bool,
  pub os: String,
  pub backend: String,
  pub screen_capture_supported: bool,
  pub input_injection_supported: bool,
  pub window_list_supported: bool,
  pub a11y_supported: bool,
  pub virtual_cursor_supported: bool,
  pub override_shortcut: String,
  pub permissions: ComputerPermissions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerFrame {
  pub image_data_url: String,
  pub width: u32,
  pub height: u32,
  pub display_bounds: ScreenRect,
  pub active_window: Option<String>,
  pub captured_at_ms: u64,
  pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerSessionSnapshot {
  pub session_id: Option<String>,
  pub phase: ComputerSessionPhase,
  pub mode: ComputerSessionMode,
  pub frame_count: u64,
  pub action_count: u64,
  pub last_action: Option<String>,
  pub paused_reason: Option<String>,
  pub last_cursor_pos: Option<Point>,
  pub active_window: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ComputerAction {
  Move {
    x: i32,
    y: i32,
  },
  Click {
    x: i32,
    y: i32,
    #[serde(default = "default_button")]
    button: String,
    #[serde(default)]
    double: bool,
  },
  Scroll {
    x: i32,
    y: i32,
    delta_y: i32,
  },
  TypeText {
    text: String,
  },
  Key {
    key: String,
  },
  MinimizeWindow {
    #[serde(default, alias = "windowId")]
    window_id: u64,
    #[serde(default, alias = "titleContains")]
    title_contains: String,
  },
  MinimizeAll {
    #[serde(default, alias = "excludeTitleContains")]
    exclude_title_contains: String,
  },
}

fn default_button() -> String {
  "left".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerActionResult {
  pub ok: bool,
  pub action: String,
  pub error: Option<String>,
  pub paused_by_user: bool,
  pub session: ComputerSessionSnapshot,
}

/// Core session state machine with pure, platform-independent guard logic.
pub struct ComputerSessionCore {
  pub session_id: Option<String>,
  pub phase: ComputerSessionPhase,
  pub mode: ComputerSessionMode,
  pub frame_count: u64,
  pub action_count: u64,
  pub last_action: Option<String>,
  pub paused_reason: Option<String>,
  pub last_agent_cursor: Option<Point>,
  pub active_window: Option<String>,
  last_esc_down_ms: Option<u64>,
  seq: u64,
}

impl Default for ComputerSessionCore {
  fn default() -> Self {
    Self {
      session_id: None,
      phase: ComputerSessionPhase::Idle,
      mode: ComputerSessionMode::Observe,
      frame_count: 0,
      action_count: 0,
      last_action: None,
      paused_reason: None,
      last_agent_cursor: None,
      active_window: None,
      last_esc_down_ms: None,
      seq: 0,
    }
  }
}

/// Maximum unintended physical cursor drift (in screen pixels) before yielding
/// control to the user automatically.
pub const HUMAN_OVERRIDE_MOUSE_DELTA_PX: i32 = 24;

/// Maximum interval between two `Esc` taps to trigger instant hard-stop.
pub const DOUBLE_ESC_WINDOW_MS: u64 = 550;

impl ComputerSessionCore {
  pub fn start(&mut self, mode: ComputerSessionMode) -> ComputerSessionSnapshot {
    self.seq = self.seq.saturating_add(1);
    self.session_id = Some(format!("cu-{}", self.seq));
    self.mode = mode;
    self.phase = ComputerSessionPhase::Observing;
    self.frame_count = 0;
    self.action_count = 0;
    self.last_action = None;
    self.paused_reason = None;
    self.last_agent_cursor = None;
    self.last_esc_down_ms = None;
    self.snapshot()
  }

  pub fn pause(&mut self, reason: impl Into<String>) -> ComputerSessionSnapshot {
    if matches!(self.phase, ComputerSessionPhase::Observing | ComputerSessionPhase::Acting) {
      self.phase = ComputerSessionPhase::PausedByUser;
      self.paused_reason = Some(reason.into());
    }
    self.snapshot()
  }

  pub fn stop(&mut self) -> ComputerSessionSnapshot {
    self.phase = ComputerSessionPhase::Stopped;
    self.paused_reason = None;
    self.last_agent_cursor = None;
    self.last_esc_down_ms = None;
    self.snapshot()
  }

  pub fn record_frame(&mut self, active_window: Option<String>) {
    self.frame_count = self.frame_count.saturating_add(1);
    if active_window.is_some() {
      self.active_window = active_window;
    }
  }

  /// Detects if the user physically moved the mouse since the agent's last
  /// placed cursor coordinate.
  pub fn check_mouse_override(&mut self, current_cursor: Point) -> bool {
    let Some(expected) = self.last_agent_cursor else {
      return false;
    };
    let dx = (current_cursor.x - expected.x).abs();
    let dy = (current_cursor.y - expected.y).abs();
    if dx > HUMAN_OVERRIDE_MOUSE_DELTA_PX || dy > HUMAN_OVERRIDE_MOUSE_DELTA_PX {
      self.phase = ComputerSessionPhase::PausedByUser;
      self.paused_reason = Some("Paused automatically because you moved the mouse.".to_string());
      return true;
    }
    false
  }

  /// Feed an `Esc` key-down timestamp; returns `true` when a double-tap stop fires.
  pub fn register_esc_tap(&mut self, now_ms: u64) -> bool {
    if let Some(prev) = self.last_esc_down_ms {
      if now_ms.saturating_sub(prev) <= DOUBLE_ESC_WINDOW_MS {
        self.last_esc_down_ms = None;
        self.stop();
        self.paused_reason = Some("Stopped via Esc Esc override.".to_string());
        return true;
      }
    }
    self.last_esc_down_ms = Some(now_ms);
    false
  }

  /// Guard check before executing any input action.
  pub fn ensure_can_act(&self) -> Result<(), String> {
    match self.phase {
      ComputerSessionPhase::Idle | ComputerSessionPhase::Stopped => {
        Err("Computer Use session is not active. Start a session first.".to_string())
      }
      ComputerSessionPhase::PausedByUser => Err(
        self.paused_reason
          .clone()
          .unwrap_or_else(|| "Computer Use session is paused by user.".to_string()),
      ),
      ComputerSessionPhase::Observing | ComputerSessionPhase::Acting => {
        if self.mode == ComputerSessionMode::Observe {
          Err("Session is in Observe-only mode; input injection is disabled.".to_string())
        } else {
          Ok(())
        }
      }
    }
  }

  pub fn snapshot(&self) -> ComputerSessionSnapshot {
    ComputerSessionSnapshot {
      session_id: self.session_id.clone(),
      phase: self.phase,
      mode: self.mode,
      frame_count: self.frame_count,
      action_count: self.action_count,
      last_action: self.last_action.clone(),
      paused_reason: self.paused_reason.clone(),
      last_cursor_pos: self.last_agent_cursor,
      active_window: self.active_window.clone(),
    }
  }
}

/// Convert absolute screen coordinates to Win32 `SendInput` normalized `[0, 65535]`.
pub fn normalize_virtual_screen_coord(value: i32, origin: i32, span: i32) -> i32 {
  if span <= 1 {
    return 0;
  }
  let clamped = (value - origin).clamp(0, span - 1) as i64;
  ((clamped * 65535) / (span as i64 - 1)) as i32
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn session_blocks_actions_when_idle_or_observe_only() {
    let mut core = ComputerSessionCore::default();
    assert!(core.ensure_can_act().is_err());

    core.start(ComputerSessionMode::Observe);
    assert_eq!(core.phase, ComputerSessionPhase::Observing);
    assert!(core.ensure_can_act().is_err());

    core.start(ComputerSessionMode::Ask);
    assert!(core.ensure_can_act().is_ok());

    core.pause("user paused");
    assert_eq!(core.phase, ComputerSessionPhase::PausedByUser);
    assert!(core.ensure_can_act().is_err());
  }

  #[test]
  fn mouse_override_triggers_pause_only_beyond_threshold() {
    let mut core = ComputerSessionCore::default();
    core.start(ComputerSessionMode::Autonomous);
    core.last_agent_cursor = Some(Point { x: 500, y: 300 });

    assert!(!core.check_mouse_override(Point { x: 510, y: 308 }));
    assert_eq!(core.phase, ComputerSessionPhase::Observing);

    assert!(core.check_mouse_override(Point { x: 560, y: 300 }));
    assert_eq!(core.phase, ComputerSessionPhase::PausedByUser);
    assert!(core.ensure_can_act().is_err());
  }

  #[test]
  fn double_esc_triggers_hard_stop_within_window() {
    let mut core = ComputerSessionCore::default();
    core.start(ComputerSessionMode::Autonomous);

    assert!(!core.register_esc_tap(1000));
    assert_eq!(core.phase, ComputerSessionPhase::Observing);

    // Too late -> does not stop
    assert!(!core.register_esc_tap(2000));
    assert_eq!(core.phase, ComputerSessionPhase::Observing);

    // Within 550ms -> hard stop
    assert!(core.register_esc_tap(2300));
    assert_eq!(core.phase, ComputerSessionPhase::Stopped);
  }

  #[test]
  fn normalizes_virtual_screen_coordinates_safely() {
    assert_eq!(normalize_virtual_screen_coord(0, 0, 1920), 0);
    assert_eq!(normalize_virtual_screen_coord(1919, 0, 1920), 65535);
    assert_eq!(normalize_virtual_screen_coord(5000, 0, 1920), 65535);
    assert_eq!(normalize_virtual_screen_coord(-100, 0, 1920), 0);
    // Secondary monitor shifted left (-1920..0)
    assert_eq!(normalize_virtual_screen_coord(-1920, -1920, 1920), 0);
    assert_eq!(normalize_virtual_screen_coord(-1, -1920, 1920), 65535);
    assert_eq!(normalize_virtual_screen_coord(10, 0, 0), 0);
  }

  #[test]
  fn deserializes_both_camel_and_snake_case_minimize_fields() {
    let camel_all: ComputerAction = serde_json::from_str(
      r#"{"type":"minimize_all","excludeTitleContains":"HermOS"}"#,
    )
    .expect("camelCase minimize_all");
    match camel_all {
      ComputerAction::MinimizeAll {
        exclude_title_contains,
      } => assert_eq!(exclude_title_contains, "HermOS"),
      _ => panic!("wrong variant"),
    }

    let camel_win: ComputerAction = serde_json::from_str(
      r#"{"type":"minimize_window","windowId":42,"titleContains":"Chrome"}"#,
    )
    .expect("camelCase minimize_window");
    match camel_win {
      ComputerAction::MinimizeWindow {
        window_id,
        title_contains,
      } => {
        assert_eq!(window_id, 42);
        assert_eq!(title_contains, "Chrome");
      }
      _ => panic!("wrong variant"),
    }

    let snake_win: ComputerAction = serde_json::from_str(
      r#"{"type":"minimize_window","window_id":7,"title_contains":"Code"}"#,
    )
    .expect("snake_case minimize_window");
    match snake_win {
      ComputerAction::MinimizeWindow {
        window_id,
        title_contains,
      } => {
        assert_eq!(window_id, 7);
        assert_eq!(title_contains, "Code");
      }
      _ => panic!("wrong variant"),
    }
  }
}

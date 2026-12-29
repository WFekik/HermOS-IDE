use std::mem::size_of;
use std::time::Instant;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Gdi::{
  BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
  ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC,
  HGDIOBJ, SRCCOPY,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
  GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
  KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN,
  MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
  MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
  MOUSEINPUT, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_F1,
  VK_HOME, VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE,
  VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
  EnumWindows, GetCursorPos, GetForegroundWindow, GetSystemMetrics, GetWindowLongW, GetWindowRect,
  GetWindowTextW, IsIconic, IsWindowVisible, ShowWindow, GWL_EXSTYLE, SM_CXVIRTUALSCREEN,
  SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_MINIMIZE, WS_EX_TOOLWINDOW,
};

use super::session::{
  normalize_virtual_screen_coord, ComputerAction, ComputerFrame, ComputerWindowInfo, Point,
  ScreenRect,
};

struct ScreenDcGuard(HDC);
impl Drop for ScreenDcGuard {
  fn drop(&mut self) {
    if !self.0.is_invalid() {
      unsafe {
        let _ = ReleaseDC(None, self.0);
      }
    }
  }
}

struct MemDcGuard(HDC);
impl Drop for MemDcGuard {
  fn drop(&mut self) {
    if !self.0.is_invalid() {
      unsafe {
        let _ = DeleteDC(self.0);
      }
    }
  }
}

struct BitmapGuard {
  dc: HDC,
  prev: HGDIOBJ,
  bitmap: HBITMAP,
}
impl Drop for BitmapGuard {
  fn drop(&mut self) {
    unsafe {
      if !self.prev.is_invalid() {
        let _ = SelectObject(self.dc, self.prev);
      }
      if !self.bitmap.is_invalid() {
        let _ = DeleteObject(self.bitmap.into());
      }
    }
  }
}

pub fn virtual_screen_bounds() -> ScreenRect {
  unsafe {
    ScreenRect {
      x: GetSystemMetrics(SM_XVIRTUALSCREEN),
      y: GetSystemMetrics(SM_YVIRTUALSCREEN),
      width: GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1),
      height: GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1),
    }
  }
}

pub fn get_cursor_pos() -> Result<Point, String> {
  let mut pt = POINT::default();
  unsafe { GetCursorPos(&mut pt) }.map_err(|e| format!("GetCursorPos failed: {e}"))?;
  Ok(Point { x: pt.x, y: pt.y })
}

pub fn drain_escape_key() {
  unsafe {
    let _ = GetAsyncKeyState(VK_ESCAPE.0 as i32);
  }
}

pub fn is_escape_pressed() -> bool {
  // Check both currently held (0x8000) and pressed since last call (0x0001)
  // so quick Escape taps between agent actions are not missed.
  unsafe { (GetAsyncKeyState(VK_ESCAPE.0 as i32) as u16 & 0x8001) != 0 }
}

const SKIPPED_SHELL_TITLES: &[&str] = &["Program Manager", "HermOS Computer Bar"];

pub(crate) fn should_skip_minimize_window(
  title: &str,
  exclude_sub_lower: &str,
  is_tool_window: bool,
) -> bool {
  if is_tool_window {
    return true;
  }
  if SKIPPED_SHELL_TITLES
    .iter()
    .any(|skip| title.eq_ignore_ascii_case(skip))
  {
    return true;
  }
  if !exclude_sub_lower.is_empty() && title.to_ascii_lowercase().contains(exclude_sub_lower) {
    return true;
  }
  false
}

fn is_tool_window(hwnd: HWND) -> bool {
  let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
  (ex_style & WS_EX_TOOLWINDOW.0) != 0
}

fn read_window_title(hwnd: HWND) -> String {
  let mut buf = [0u16; 512];
  let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
  if len <= 0 {
    return String::new();
  }
  String::from_utf16_lossy(&buf[..len as usize]).trim().to_string()
}

pub fn active_window_title() -> Option<String> {
  let hwnd = unsafe { GetForegroundWindow() };
  if hwnd.is_invalid() {
    return None;
  }
  let title = read_window_title(hwnd);
  if title.is_empty() {
    None
  } else {
    Some(title)
  }
}

struct EnumState {
  fg: HWND,
  out: Vec<ComputerWindowInfo>,
}

unsafe extern "system" fn enum_windows_cb(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
  let state = &mut *(lparam.0 as *mut EnumState);
  if state.out.len() >= 64 {
    return windows::core::BOOL(0);
  }
  if !IsWindowVisible(hwnd).as_bool() {
    return windows::core::BOOL(1);
  }
  let title = read_window_title(hwnd);
  if title.is_empty() {
    return windows::core::BOOL(1);
  }
  let mut rect = RECT::default();
  if GetWindowRect(hwnd, &mut rect).is_err() {
    return windows::core::BOOL(1);
  }
  let width = rect.right - rect.left;
  let height = rect.bottom - rect.top;
  if width < 40 || height < 30 {
    return windows::core::BOOL(1);
  }
  state.out.push(ComputerWindowInfo {
    id: hwnd.0 as usize as u64,
    title,
    bounds: ScreenRect {
      x: rect.left,
      y: rect.top,
      width,
      height,
    },
    focused: hwnd == state.fg,
  });
  windows::core::BOOL(1)
}

pub fn list_windows() -> Result<Vec<ComputerWindowInfo>, String> {
  let fg = unsafe { GetForegroundWindow() };
  let mut state = EnumState {
    fg,
    out: Vec::with_capacity(32),
  };
  unsafe {
    EnumWindows(Some(enum_windows_cb), LPARAM(&mut state as *mut EnumState as isize))
      .map_err(|e| format!("EnumWindows failed: {e}"))?;
  }
  state.out.sort_by_key(|w| !w.focused);
  Ok(state.out)
}

pub fn capture_frame(max_width: Option<u32>) -> Result<ComputerFrame, String> {
  let started = Instant::now();
  let bounds = virtual_screen_bounds();
  let src_w = bounds.width as usize;
  let src_h = bounds.height as usize;

  let screen_dc = ScreenDcGuard(unsafe { GetDC(None) });
  if screen_dc.0.is_invalid() {
    return Err("GetDC(None) failed.".to_string());
  }
  let mem_dc = MemDcGuard(unsafe { CreateCompatibleDC(Some(screen_dc.0)) });
  if mem_dc.0.is_invalid() {
    return Err("CreateCompatibleDC failed.".to_string());
  }
  let bitmap = unsafe { CreateCompatibleBitmap(screen_dc.0, bounds.width, bounds.height) };
  if bitmap.is_invalid() {
    return Err("CreateCompatibleBitmap failed.".to_string());
  }
  let prev = unsafe { SelectObject(mem_dc.0, bitmap.into()) };
  let _bmp_guard = BitmapGuard {
    dc: mem_dc.0,
    prev,
    bitmap,
  };

  unsafe {
    BitBlt(
      mem_dc.0,
      0,
      0,
      bounds.width,
      bounds.height,
      Some(screen_dc.0),
      bounds.x,
      bounds.y,
      SRCCOPY,
    )
    .map_err(|e| format!("BitBlt failed: {e}"))?;
  }

  let mut bmi = BITMAPINFO {
    bmiHeader: BITMAPINFOHEADER {
      biSize: size_of::<BITMAPINFOHEADER>() as u32,
      biWidth: bounds.width,
      biHeight: -bounds.height, // top-down DIB
      biPlanes: 1,
      biBitCount: 32,
      biCompression: BI_RGB.0,
      ..Default::default()
    },
    ..Default::default()
  };

  let pixel_bytes = src_w
    .checked_mul(src_h)
    .and_then(|px| px.checked_mul(4))
    .ok_or_else(|| "Virtual screen dimensions overflow buffer size.".to_string())?;
  let mut bgra = vec![0u8; pixel_bytes];
  let rows = unsafe {
    GetDIBits(
      mem_dc.0,
      bitmap,
      0,
      bounds.height as u32,
      Some(bgra.as_mut_ptr() as *mut _),
      &mut bmi,
      DIB_RGB_COLORS,
    )
  };
  if rows == 0 {
    return Err("GetDIBits returned 0 rows.".to_string());
  }

  let target_w_limit = max_width.unwrap_or(1280).clamp(320, 2560) as usize;
  let (out_w, out_h) = if src_w > target_w_limit {
    let scaled_h = ((src_h * target_w_limit) / src_w).max(1);
    (target_w_limit, scaled_h)
  } else {
    (src_w, src_h)
  };

  // Desktop frames are opaque; 3-byte RGB cuts PNG encode work and base64 size by ~25%.
  let mut rgb = Vec::with_capacity(out_w * out_h * 3);
  for dy in 0..out_h {
    let sy = (dy * src_h) / out_h;
    let row_off = sy * src_w * 4;
    for dx in 0..out_w {
      let sx = (dx * src_w) / out_w;
      let idx = row_off + sx * 4;
      rgb.push(bgra[idx + 2]); // R
      rgb.push(bgra[idx + 1]); // G
      rgb.push(bgra[idx]); // B
    }
  }

  let mut png_bytes = Vec::with_capacity(rgb.len() / 6);
  {
    let mut encoder = png::Encoder::new(&mut png_bytes, out_w as u32, out_h as u32);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder
      .write_header()
      .map_err(|e| format!("PNG header error: {e}"))?;
    writer
      .write_image_data(&rgb)
      .map_err(|e| format!("PNG encode error: {e}"))?;
  }

  let captured_at_ms = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0);

  Ok(ComputerFrame {
    image_data_url: format!("data:image/png;base64,{}", BASE64.encode(&png_bytes)),
    width: out_w as u32,
    height: out_h as u32,
    display_bounds: bounds,
    active_window: active_window_title(),
    captured_at_ms,
    elapsed_ms: started.elapsed().as_millis() as u64,
  })
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
  if inputs.is_empty() {
    return Ok(());
  }
  let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
  if sent as usize != inputs.len() {
    return Err(format!(
      "SendInput delivered {sent} of {} events (UIPI or blocked input).",
      inputs.len()
    ));
  }
  Ok(())
}

fn mouse_move_input(x: i32, y: i32) -> INPUT {
  let bounds = virtual_screen_bounds();
  let nx = normalize_virtual_screen_coord(x, bounds.x, bounds.width);
  let ny = normalize_virtual_screen_coord(y, bounds.y, bounds.height);
  INPUT {
    r#type: INPUT_MOUSE,
    Anonymous: INPUT_0 {
      mi: MOUSEINPUT {
        dx: nx,
        dy: ny,
        mouseData: 0,
        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        time: 0,
        dwExtraInfo: 0,
      },
    },
  }
}

fn mouse_flag_input(flag: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS, data: u32) -> INPUT {
  INPUT {
    r#type: INPUT_MOUSE,
    Anonymous: INPUT_0 {
      mi: MOUSEINPUT {
        dx: 0,
        dy: 0,
        mouseData: data,
        dwFlags: flag,
        time: 0,
        dwExtraInfo: 0,
      },
    },
  }
}

fn key_input(vk: VIRTUAL_KEY, key_up: bool) -> INPUT {
  INPUT {
    r#type: INPUT_KEYBOARD,
    Anonymous: INPUT_0 {
      ki: KEYBDINPUT {
        wVk: vk,
        wScan: 0,
        dwFlags: if key_up { KEYEVENTF_KEYUP } else { Default::default() },
        time: 0,
        dwExtraInfo: 0,
      },
    },
  }
}

fn parse_named_key(token: &str) -> Option<VIRTUAL_KEY> {
  match token.trim().to_ascii_lowercase().as_str() {
    "enter" | "return" => Some(VK_RETURN),
    "esc" | "escape" => Some(VK_ESCAPE),
    "tab" => Some(VK_TAB),
    "backspace" => Some(VK_BACK),
    "del" | "delete" => Some(VK_DELETE),
    "space" => Some(VK_SPACE),
    "up" | "arrowup" => Some(VK_UP),
    "down" | "arrowdown" => Some(VK_DOWN),
    "left" | "arrowleft" => Some(VK_LEFT),
    "right" | "arrowright" => Some(VK_RIGHT),
    "home" => Some(VK_HOME),
    "end" => Some(VK_END),
    "pageup" => Some(VK_PRIOR),
    "pagedown" => Some(VK_NEXT),
    "ctrl" | "control" => Some(VK_CONTROL),
    "shift" => Some(VK_SHIFT),
    "alt" => Some(VK_MENU),
    "win" | "super" | "meta" => Some(VK_LWIN),
    s if s.starts_with('f') && s.len() <= 3 => {
      let n: u16 = s[1..].parse().ok()?;
      if (1..=12).contains(&n) {
        Some(VIRTUAL_KEY(VK_F1.0 + (n - 1)))
      } else {
        None
      }
    }
    s if s.len() == 1 => {
      let b = s.as_bytes()[0].to_ascii_uppercase();
      if b.is_ascii_alphanumeric() {
        Some(VIRTUAL_KEY(b as u16))
      } else {
        None
      }
    }
    _ => None,
  }
}

pub fn execute_action(action: &ComputerAction) -> Result<(String, Option<Point>), String> {
  match action {
    ComputerAction::Move { x, y } => {
      send_inputs(&[mouse_move_input(*x, *y)])?;
      Ok((format!("move({x}, {y})"), Some(Point { x: *x, y: *y })))
    }
    ComputerAction::Click {
      x,
      y,
      button,
      double,
    } => {
      let (down, up) = match button.to_ascii_lowercase().as_str() {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
      };
      let mut seq = vec![mouse_move_input(*x, *y), mouse_flag_input(down, 0), mouse_flag_input(up, 0)];
      if *double {
        seq.push(mouse_flag_input(down, 0));
        seq.push(mouse_flag_input(up, 0));
      }
      send_inputs(&seq)?;
      Ok((
        format!("{}click({x}, {y}, {button})", if *double { "double_" } else { "" }),
        Some(Point { x: *x, y: *y }),
      ))
    }
    ComputerAction::Scroll { x, y, delta_y } => {
      let wheel = (*delta_y).clamp(-1200, 1200) as i32 as u32;
      send_inputs(&[mouse_move_input(*x, *y), mouse_flag_input(MOUSEEVENTF_WHEEL, wheel)])?;
      Ok((format!("scroll({x}, {y}, {delta_y})"), Some(Point { x: *x, y: *y })))
    }
    ComputerAction::TypeText { text } => {
      let char_count = text.chars().count();
      if char_count > 2000 {
        return Err("Text payload exceeds 2000 character safety cap.".to_string());
      }
      let utf16: Vec<u16> = text.encode_utf16().collect();
      let mut seq = Vec::with_capacity(utf16.len() * 2);
      for code in utf16 {
        if code == b'\r' as u16 {
          continue;
        }
        if code == b'\n' as u16 {
          seq.push(key_input(VK_RETURN, false));
          seq.push(key_input(VK_RETURN, true));
          continue;
        }
        seq.push(INPUT {
          r#type: INPUT_KEYBOARD,
          Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
              wVk: VIRTUAL_KEY(0),
              wScan: code,
              dwFlags: KEYEVENTF_UNICODE,
              time: 0,
              dwExtraInfo: 0,
            },
          },
        });
        seq.push(INPUT {
          r#type: INPUT_KEYBOARD,
          Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
              wVk: VIRTUAL_KEY(0),
              wScan: code,
              dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
              time: 0,
              dwExtraInfo: 0,
            },
          },
        });
      }
      send_inputs(&seq)?;
      Ok((format!("type_text({char_count} chars)"), None))
    }
    ComputerAction::Key { key } => {
      let parts: Vec<&str> = key.split('+').map(str::trim).filter(|s| !s.is_empty()).collect();
      if parts.is_empty() || parts.len() > 4 {
        return Err(format!("Unsupported key chord: {key}"));
      }
      let mut vks = Vec::with_capacity(parts.len());
      for part in parts {
        let vk = parse_named_key(part).ok_or_else(|| format!("Unsupported key token: {part}"))?;
        vks.push(vk);
      }
      let mut seq = Vec::with_capacity(vks.len() * 2);
      for vk in &vks {
        seq.push(key_input(*vk, false));
      }
      for vk in vks.iter().rev() {
        seq.push(key_input(*vk, true));
      }
      send_inputs(&seq)?;
      Ok((format!("key({key})"), None))
    }
    ComputerAction::MinimizeWindow {
      window_id,
      title_contains,
    } => {
      let windows = list_windows()?;
      let sub = title_contains.trim().to_ascii_lowercase();
      let mut count = 0usize;
      for w in windows {
        let hwnd = HWND(w.id as usize as *mut core::ffi::c_void);
        if unsafe { IsIconic(hwnd).as_bool() } {
          continue;
        }
        let id_hit = *window_id != 0 && w.id == *window_id;
        let title_hit = !sub.is_empty() && w.title.to_ascii_lowercase().contains(&sub);
        if id_hit || title_hit {
          let _ = unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
          count += 1;
        }
      }
      Ok((format!("minimize_window({count} matched)"), None))
    }
    ComputerAction::MinimizeAll {
      exclude_title_contains,
    } => {
      let windows = list_windows()?;
      let ex = exclude_title_contains.trim().to_ascii_lowercase();
      let mut count = 0usize;
      for w in windows {
        let hwnd = HWND(w.id as usize as *mut core::ffi::c_void);
        if should_skip_minimize_window(&w.title, &ex, is_tool_window(hwnd)) {
          continue;
        }
        if unsafe { IsIconic(hwnd).as_bool() } {
          continue;
        }
        let _ = unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
        count += 1;
      }
      Ok((format!("minimize_all({count} windows)"), None))
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn parses_function_keys_and_rejects_invalid_tokens() {
    assert_eq!(parse_named_key("f1"), Some(VK_F1));
    assert_eq!(parse_named_key("F12"), Some(VIRTUAL_KEY(VK_F1.0 + 11)));
    assert_eq!(parse_named_key("f13"), None);
    assert_eq!(parse_named_key("f0"), None);
    assert_eq!(parse_named_key("enter"), Some(VK_RETURN));
    assert_eq!(parse_named_key("a"), Some(VIRTUAL_KEY(b'A' as u16)));
    assert_eq!(parse_named_key("unknown_key"), None);
  }

  #[test]
  fn minimize_all_skips_shell_bar_tool_windows_and_exclusions() {
    assert!(should_skip_minimize_window("Program Manager", "", false));
    assert!(should_skip_minimize_window("HermOS Computer Bar", "", false));
    assert!(should_skip_minimize_window("Overlay", "", true));
    assert!(should_skip_minimize_window("HermOS IDE", "hermos", false));
    assert!(!should_skip_minimize_window("Google Chrome", "hermos", false));
  }
}

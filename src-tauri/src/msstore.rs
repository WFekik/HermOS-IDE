//! In-app Microsoft Store updates for Store-installed (MSIX) builds.
//!
//! `Windows.Services.Store` is the supported update API for Store-published
//! packages. The `AppInstallManager` namespace is restricted to Microsoft
//! apps, so it is deliberately not used here. Every failure degrades to a
//! response the frontend can recover from by opening the Store update page.

use serde::Serialize;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StoreUpdateStatus {
  Started,
  NoUpdate,
  NotPackaged,
  Unavailable,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreUpdateResponse {
  pub status: StoreUpdateStatus,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub message: Option<String>,
}

impl StoreUpdateResponse {
  fn status(status: StoreUpdateStatus) -> Self {
    Self {
      status,
      message: None,
    }
  }

  fn unavailable(message: impl Into<String>) -> Self {
    Self {
      status: StoreUpdateStatus::Unavailable,
      message: Some(message.into()),
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StoreCheckStatus {
  Available,
  UpToDate,
  NotPackaged,
  Unavailable,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreCheckResponse {
  pub status: StoreCheckStatus,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub version: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub mandatory: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub message: Option<String>,
}

impl StoreCheckResponse {
  fn status(status: StoreCheckStatus) -> Self {
    Self {
      status,
      version: None,
      mandatory: None,
      message: None,
    }
  }

  fn available(version: Option<String>, mandatory: bool) -> Self {
    Self {
      status: StoreCheckStatus::Available,
      version,
      mandatory: Some(mandatory),
      message: None,
    }
  }

  fn unavailable(message: impl Into<String>) -> Self {
    Self {
      status: StoreCheckStatus::Unavailable,
      version: None,
      mandatory: None,
      message: Some(message.into()),
    }
  }
}

/// Checks Microsoft Store for available package updates via the official
/// `Windows.Services.Store.StoreContext` API (MSIX installs only).
#[tauri::command]
pub async fn check_msstore_update(app: tauri::AppHandle) -> StoreCheckResponse {
  if !matches!(crate::commands::is_msix_package(), Some(true)) {
    return StoreCheckResponse::status(StoreCheckStatus::NotPackaged);
  }

  #[cfg(target_os = "windows")]
  {
    match tokio::time::timeout(Duration::from_secs(15), check_windows_store_update(app)).await {
      Ok(Ok(response)) => response,
      Ok(Err(message)) => StoreCheckResponse::unavailable(message),
      Err(_) => StoreCheckResponse::unavailable("Microsoft Store update check timed out"),
    }
  }

  #[cfg(not(target_os = "windows"))]
  {
    let _ = app;
    StoreCheckResponse::status(StoreCheckStatus::NotPackaged)
  }
}

/// Starts the Store update for the running package.
///
/// Returns as soon as the Store accepts the update; the Store owns the
/// download/install from there and closes the app when the package must be
/// replaced. A 20s cap keeps a hung Store service from freezing the update
/// button forever — the frontend then opens the Store updates page instead.
#[tauri::command]
pub async fn start_msstore_update(app: tauri::AppHandle) -> StoreUpdateResponse {
  if !matches!(crate::commands::is_msix_package(), Some(true)) {
    return StoreUpdateResponse::status(StoreUpdateStatus::NotPackaged);
  }

  #[cfg(target_os = "windows")]
  {
    match tokio::time::timeout(Duration::from_secs(20), start_windows_store_update(app)).await {
      Ok(Ok(response)) => response,
      Ok(Err(message)) => StoreUpdateResponse::unavailable(message),
      Err(_) => StoreUpdateResponse::unavailable("Microsoft Store update check timed out"),
    }
  }

  #[cfg(not(target_os = "windows"))]
  {
    let _ = app;
    StoreUpdateResponse::status(StoreUpdateStatus::NotPackaged)
  }
}

#[cfg(target_os = "windows")]
async fn run_on_ui_thread<T, F>(app: &tauri::AppHandle, f: F) -> Result<T, String>
where
  T: Send + 'static,
  F: FnOnce() -> Result<T, String> + Send + 'static,
{
  let (tx, rx) = tokio::sync::oneshot::channel();
  app
    .run_on_main_thread(move || {
      let _ = tx.send(f());
    })
    .map_err(|e| format!("Failed to dispatch Store update to UI thread: {e}"))?;
  rx.await
    .map_err(|_| "UI thread dropped Microsoft Store update task".to_string())?
}

#[cfg(target_os = "windows")]
fn create_initialized_store_context(
  app: &tauri::AppHandle,
) -> Result<windows::Services::Store::StoreContext, String> {
  use tauri::Manager;
  use windows::core::Interface;
  use windows::Services::Store::StoreContext;
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::Shell::IInitializeWithWindow;

  let window = app
    .get_webview_window("main")
    .or_else(|| app.webview_windows().into_values().next())
    .ok_or_else(|| "No active window available for Microsoft Store update".to_string())?;
  let raw_hwnd = window
    .hwnd()
    .map_err(|e| format!("Failed to obtain window handle: {e}"))?;
  let hwnd = HWND(raw_hwnd.0 as *mut core::ffi::c_void);

  // Desktop Bridge (Win32) apps have no CoreWindow, so StoreContext requires an
  // owner HWND via IInitializeWithWindow before showing update dialogs
  // (otherwise RequestDownloadAndInstallStorePackageUpdatesAsync fails with 0x80070578).
  let context = StoreContext::GetDefault().map_err(winrt_error)?;
  let initializer: IInitializeWithWindow = context.cast().map_err(winrt_error)?;
  unsafe {
    initializer.Initialize(hwnd).map_err(winrt_error)?;
  }
  Ok(context)
}

#[cfg(target_os = "windows")]
fn format_package_version(major: u16, minor: u16, build: u16, revision: u16) -> String {
  if revision > 0 {
    format!("{major}.{minor}.{build}.{revision}")
  } else {
    format!("{major}.{minor}.{build}")
  }
}

#[cfg(target_os = "windows")]
async fn check_windows_store_update(app: tauri::AppHandle) -> Result<StoreCheckResponse, String> {
  let app_for_query = app.clone();
  let updates_op = run_on_ui_thread(&app, move || {
    let context = create_initialized_store_context(&app_for_query)?;
    context
      .GetAppAndOptionalStorePackageUpdatesAsync()
      .map_err(winrt_error)
  })
  .await?;

  let updates = updates_op.await.map_err(winrt_error)?;
  let count = updates.Size().map_err(winrt_error)?;
  if count == 0 {
    return Ok(StoreCheckResponse::status(StoreCheckStatus::UpToDate));
  }

  let mut version: Option<String> = None;
  let mut mandatory = false;
  for i in 0..count {
    if let Ok(update) = updates.GetAt(i) {
      if update.Mandatory().unwrap_or(false) {
        mandatory = true;
      }
      if version.is_none() {
        if let Ok(pkg) = update.Package() {
          if let Ok(id) = pkg.Id() {
            if let Ok(v) = id.Version() {
              version = Some(format_package_version(v.Major, v.Minor, v.Build, v.Revision));
            }
          }
        }
      }
    }
  }

  Ok(StoreCheckResponse::available(version, mandatory))
}

#[cfg(target_os = "windows")]
async fn start_windows_store_update(app: tauri::AppHandle) -> Result<StoreUpdateResponse, String> {
  use tauri::Emitter;

  let app_for_query = app.clone();
  let (context, updates_op) = run_on_ui_thread(&app, move || {
    let context = create_initialized_store_context(&app_for_query)?;
    let updates_op = context
      .GetAppAndOptionalStorePackageUpdatesAsync()
      .map_err(winrt_error)?;
    Ok((context, updates_op))
  })
  .await?;

  let agile_updates = {
    let updates = updates_op.await.map_err(winrt_error)?;
    let count = updates.Size().map_err(winrt_error)?;
    if count == 0 {
      return Ok(StoreUpdateResponse::status(StoreUpdateStatus::NoUpdate));
    }
    log::info!("[msstore] starting Store update for {count} package(s)");
    windows::core::AgileReference::new(&updates).map_err(winrt_error)?
  };
  let operation = run_on_ui_thread(&app, move || {
    let updates = agile_updates.resolve().map_err(winrt_error)?;
    context
      .RequestDownloadAndInstallStorePackageUpdatesAsync(&updates)
      .map_err(winrt_error)
  })
  .await?;

  // Keep the operation alive in the background so the Store can finish the
  // queue while the webview keeps rendering. Once the package is staged the
  // frontend flips to a single "restart" action; Windows may also close the
  // app when the update needs the package to be replaced.
  tauri::async_runtime::spawn(async move {
    let fail = |message: String| {
      log::warn!("[msstore] Store update failed: {message}");
      let _ = app.emit("msstore-update-failed", message);
    };
    match operation.await {
      Ok(result) => match result.OverallState() {
        Ok(state) => {
          if let Some(message) = store_update_failure_message(state) {
            fail(message);
          } else if store_update_is_ready(state) {
            log::info!("[msstore] Store update completed; restart required");
            let _ = app.emit("msstore-update-ready", ());
          } else {
            log::info!("[msstore] Store update operation completed: {state:?}");
          }
        }
        Err(error) => fail(winrt_error(error)),
      },
      Err(error) => fail(winrt_error(error)),
    }
  });

  Ok(StoreUpdateResponse::status(StoreUpdateStatus::Started))
}

#[cfg(target_os = "windows")]
fn store_update_is_ready(state: windows::Services::Store::StorePackageUpdateState) -> bool {
    use windows::Services::Store::StorePackageUpdateState as State;

    state == State::Completed
}

#[cfg(target_os = "windows")]
fn store_update_failure_message(
  state: windows::Services::Store::StorePackageUpdateState,
) -> Option<String> {
  use windows::Services::Store::StorePackageUpdateState as State;

  if [State::Pending, State::Downloading, State::Deploying, State::Completed].contains(&state) {
    return None;
  }
  let message = if state == State::Canceled {
    "Microsoft Store update was canceled".to_string()
  } else if state == State::ErrorLowBattery {
    "Microsoft Store update paused because the battery is low".to_string()
  } else if state == State::ErrorWiFiRecommended || state == State::ErrorWiFiRequired {
    "Microsoft Store update requires a Wi-Fi connection".to_string()
  } else {
    format!("Microsoft Store update failed (state {})", state.0)
  };
  Some(message)
}

#[cfg(target_os = "windows")]
fn winrt_error(error: windows::core::Error) -> String {
  format!("{error}")
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn serializes_update_statuses_for_the_frontend() {
    let started = serde_json::to_value(StoreUpdateResponse::status(StoreUpdateStatus::Started))
      .expect("serialize started");
    assert_eq!(started["status"], "started");
    assert!(started.get("message").is_none());

    let no_update =
      serde_json::to_value(StoreUpdateResponse::status(StoreUpdateStatus::NoUpdate))
        .expect("serialize no-update");
    assert_eq!(no_update["status"], "no-update");

    let not_packaged =
      serde_json::to_value(StoreUpdateResponse::status(StoreUpdateStatus::NotPackaged))
        .expect("serialize not-packaged");
    assert_eq!(not_packaged["status"], "not-packaged");

    let unavailable = serde_json::to_value(StoreUpdateResponse::unavailable("boom"))
      .expect("serialize unavailable");
    assert_eq!(unavailable["status"], "unavailable");
    assert_eq!(unavailable["message"], "boom");

    let check_avail =
      serde_json::to_value(StoreCheckResponse::available(Some("2.1.0".to_string()), true))
        .expect("serialize check available");
    assert_eq!(check_avail["status"], "available");
    assert_eq!(check_avail["version"], "2.1.0");
    assert_eq!(check_avail["mandatory"], true);

    let check_up = serde_json::to_value(StoreCheckResponse::status(StoreCheckStatus::UpToDate))
      .expect("serialize check up-to-date");
    assert_eq!(check_up["status"], "up-to-date");
    assert!(check_up.get("version").is_none());
  }

  #[cfg(target_os = "windows")]
  #[test]
  fn formats_msix_package_version_cleanly() {
    assert_eq!(format_package_version(2, 1, 0, 0), "2.1.0");
    assert_eq!(format_package_version(2, 1, 0, 4), "2.1.0.4");
  }

  #[cfg(target_os = "windows")]
  #[test]
  fn maps_store_operation_states_to_recoverable_failures() {
    use windows::Services::Store::StorePackageUpdateState as State;

    assert!(store_update_failure_message(State::Downloading).is_none());
    assert!(store_update_failure_message(State::Completed).is_none());
    assert!(
      store_update_failure_message(State::Canceled)
        .expect("cancellation")
        .contains("canceled")
    );
    assert!(store_update_failure_message(State::OtherError).is_some());
    assert!(
      store_update_failure_message(State::ErrorWiFiRequired)
        .expect("Wi-Fi requirement")
        .contains("Wi-Fi")
    );
  }

  #[cfg(target_os = "windows")]
  #[test]
  fn marks_only_completed_store_updates_as_ready() {
    use windows::Services::Store::StorePackageUpdateState as State;

    assert!(store_update_is_ready(State::Completed));
    assert!(!store_update_is_ready(State::Pending));
    assert!(!store_update_is_ready(State::Downloading));
    assert!(!store_update_is_ready(State::Deploying));
    assert!(!store_update_is_ready(State::Canceled));
  }
}

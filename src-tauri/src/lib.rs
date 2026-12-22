use std::io::Write;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, RunEvent};

mod browser_webview;
mod commands;
mod msstore;
mod server;
mod window;

use server::{PORT_RANGE_END, PORT_RANGE_START};
#[cfg(test)]
use server::strip_verbatim_prefix;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Locate the bundled Node.js sidecar. Tauri `externalBin` sidecars may be
/// placed next to the executable (Windows NSIS), in a binaries folder, or inside
/// the resource dir depending on bundler version/target.
fn find_bundled_node(app: &tauri::AppHandle) -> Option<PathBuf> {
  let mut search_dirs = Vec::new();
  if let Ok(d) = app.path().resource_dir() {
    search_dirs.push(d.clone());
    search_dirs.push(d.join("binaries"));
    search_dirs.push(d.join("resources"));
    search_dirs.push(d.join("resources").join("binaries"));
  }
  if let Ok(exe) = std::env::current_exe() {
    if let Some(parent) = exe.parent() {
      search_dirs.push(parent.to_path_buf());
      search_dirs.push(parent.join("binaries"));
      search_dirs.push(parent.join("resources"));
      search_dirs.push(parent.join("resources").join("binaries"));
      if let Some(grandparent) = parent.parent() {
        search_dirs.push(grandparent.to_path_buf());
        search_dirs.push(grandparent.join("resources"));
      }
    }
  }
  for dir in search_dirs {
    if dir.exists() {
      if let Some(p) = find_node_in_dir(&dir) {
        return Some(p);
      }
    }
  }
  None
}

fn find_node_in_dir(dir: &Path) -> Option<PathBuf> {
  let entries = std::fs::read_dir(dir).ok()?;
  let mut candidates: Vec<PathBuf> = entries
    .filter_map(|e| e.ok())
    .map(|e| e.path())
    .filter(|p| {
      let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
      n == "node" || n == "node.exe" || (n.starts_with("node-") && (n.ends_with(".exe") || !n.contains('.')))
    })
    .collect();
  candidates.sort_by(|a, b| {
    let an = a.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let bn = b.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let a_score = if an == "node.exe" || an == "node" { 2 } else { 1 };
    let b_score = if bn == "node.exe" || bn == "node" { 2 } else { 1 };
    b_score.cmp(&a_score).then_with(|| b.file_name().cmp(&a.file_name()))
  });
  candidates.into_iter().next()
}

/// Tauri command: stop the managed Node sidecar (if running) so files under
/// the install dir are not locked — e.g. right before an updater install
/// replaces them. Best-effort: always Ok, failures are only logged.
#[tauri::command]
fn stop_node_sidecar(app: tauri::AppHandle) -> Result<bool, String> {
  // Take the child out from under a SHORT guard, then kill outside it: the
  // kill waits up to ~5s + 500ms grace, and holding the mutex across that
  // would serialize concurrent invokers / the exit handler behind it.
  let mut stopped_any = false;
  let child = if let Some(state) = app.try_state::<NodeProcess>() {
    state.0.lock().unwrap_or_else(|e| e.into_inner()).take()
  } else {
    None
  };
  if let Some(mut child) = child {
    log::info!("Stopping Node server (pid {}) for update", child.id());
    kill_node_child(&mut child);
    if let Ok(dir) = app.path().app_data_dir() {
      let _ = std::fs::remove_file(dir.join("node.pid"));
    }
    stopped_any = true;
  } else if let Ok(dir) = app.path().app_data_dir() {
    // In-memory slot is empty (crashed child, or state lost) but a stale
    // pidfile may still point at a live Node holding install-dir locks — and
    // this command exists precisely to release those locks before an update.
    // Fall back to the verified pidfile kill so the updater never proceeds
    // with a locked `_up_` staging dir.
    let before = std::fs::read_to_string(dir.join("node.pid")).unwrap_or_default();
    kill_stale_pidfile(&dir);
    if !before.trim().is_empty() {
      stopped_any = true;
    }
  }
  // Orphan sweep (Windows, update path only — never boot): the slot + pidfile
  // above cannot see a Node that outlived its parent (Rust crash with a lost
  // pidfile). Such an orphan keeps node.exe + loaded *.node modules locked
  // and drives NSIS straight into "Error opening file for writing" dialogs.
  // Path-scoped: only node.exe processes whose executable lives under OUR
  // install dirs are candidates; a user's own Node is never touched. A
  // second live app instance vetoes the sweep (its sidecar is not an
  // orphan) — the lock probe then aborts with quit-all-windows guidance.
  #[cfg(target_os = "windows")]
  if kill_scoped_orphan_nodes(&app) {
    stopped_any = true;
  }
  Ok(stopped_any)
}

/// Kill the managed child (if any) and drop the stale pidfile so the next
/// boot cannot mistake a recycled PID for our server. Use before every
/// post-spawn fatal exit — `process::exit` skips `RunEvent::Exit`, so
/// without this the orphaned Node keeps the port + install-dir locks.
fn kill_managed_child(app: &tauri::AppHandle) {
  if let Some(url_state) = app.try_state::<SplashBackendUrl>() {
    *url_state.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
  }
  // Same short-guard discipline as stop_node_sidecar: take, drop the guard,
  // then kill (which blocks).
  let child = if let Some(state) = app.try_state::<NodeProcess>() {
    state.0.lock().unwrap_or_else(|e| e.into_inner()).take()
  } else {
    None
  };
  if let Some(mut child) = child {
    kill_node_child(&mut child);
  }
  if let Ok(dir) = app.path().app_data_dir() {
    let _ = std::fs::remove_file(dir.join("node.pid"));
  }
}

/// Fatal startup failure: log everywhere we can, show a message dialog when
/// possible, then abort. Never continues with an insecure fallback.
///
/// Kills the managed Node child FIRST: `process::exit` skips `RunEvent::Exit`,
/// so without this any caller that fires after a successful spawn would leak
/// an orphaned Node holding the port + install-dir locks. Pre-spawn callers
/// are unaffected (no child to kill — no-op).
fn fail_startup(handle: &tauri::AppHandle, msg: &str) -> ! {
  kill_managed_child(handle);
  log::error!("{}", msg);
  eprintln!("{}", msg);
  let app_data = handle.path().app_data_dir().unwrap_or_default();
  if let Ok(mut f) = std::fs::OpenOptions::new()
    .create(true)
    .append(true)
    .open(app_data.join("node-debug.log"))
  {
    let _ = writeln!(f, "[startup:error] {}", msg);
  }

  let owned = msg.to_string();
  let dialog_handle = handle.clone();
  let dialog_thread = std::thread::spawn(move || {
    use tauri_plugin_dialog::DialogExt;
    let _ = dialog_handle
      .dialog()
      .message(owned)
      .title("HermOS IDE - Startup Error")
      .blocking_show();
    std::process::exit(1);
  });
  // Wait for the user to acknowledge the dialog, bounded — a headless host
  // may never render one. The previous fixed 8s sleep killed the dialog
  // underneath anyone reading the crash-log tail, which is the primary
  // debugging evidence this message exists to surface.
  let deadline = std::time::Instant::now() + Duration::from_secs(120);
  while !dialog_thread.is_finished() && std::time::Instant::now() < deadline {
    std::thread::sleep(Duration::from_millis(250));
  }
  std::process::exit(1);
}

/// Reads at most the last `max_bytes` of a file (dropping the leading partial
/// line) so crash diagnostics never load an unbounded log into memory.
fn read_file_tail(path: &Path, max_bytes: u64) -> std::io::Result<String> {
  use std::io::{Read, Seek, SeekFrom};
  let mut file = std::fs::File::open(path)?;
  let len = file.seek(SeekFrom::End(0))?;
  let start = len.saturating_sub(max_bytes);
  file.seek(SeekFrom::Start(start))?;
  let mut buf = Vec::new();
  file.read_to_end(&mut buf)?;
  let mut text = String::from_utf8_lossy(&buf).into_owned();
  if start > 0 {
    if let Some(nl) = text.find('\n') {
      text = text[nl + 1..].to_string();
    }
  }
  Ok(text)
}

/// Kill the Node child and (on Windows) its whole process tree, then WAIT for
/// the OS to actually release file locks (bounded: up to ~5s poll + 500ms
/// Windows grace; if the child demonstrably survives the kill we log and
/// return WITHOUT waiting forever — the retry loop moves to the next port
/// and the update path leans on its install retries + manual fallback).
///
/// Why the wait matters: on Windows the updater (NSIS) replaces files under
/// the install dir (the `_up_` staging step). If `install()` runs while the
/// Node sidecar is still tearing down, the install dir is still locked
/// (open `server.js` handles) and the update fails with an `_up` / "file in
/// use" lock error. Every caller that precedes an install must go through
/// this path to minimize that race (with the TS-side re-stop + install
/// retries as the backstop — a transient lock can never be ruled out
/// entirely on Windows).
fn kill_node_child(child: &mut Child) {
  // Fast path: already exited (crash/EADDRINUSE) — nothing to taskkill and
  // no grace sleep needed; this keeps port retries on the hot path.
  let already_dead = matches!(child.try_wait(), Ok(Some(_)));
  let pid = child.id();
  if !already_dead {
    #[cfg(target_os = "windows")]
    {
      let mut cmd = Command::new("taskkill");
      cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
      cmd.creation_flags(CREATE_NO_WINDOW);
      match cmd.status() {
        Ok(s) => log::info!("taskkill sent to node pid {} ({})", pid, s),
        Err(e) => log::warn!("taskkill failed for node pid {}: {}", pid, e),
      }
    }
    let _ = child.kill();
  }
  // Poll for actual exit up to 5s (Next.js graceful shutdown can take a
  // moment); then give Windows an extra beat to drop file locks.
  // Skipped entirely when the child was already dead on entry.
  if !already_dead {
    for _ in 0..50 {
      match child.try_wait() {
        Ok(Some(_)) => break,
        Ok(None) => std::thread::sleep(Duration::from_millis(100)),
        Err(_) => break,
      }
    }
    // Bounded reap: if the kill genuinely failed the child is still alive —
    // blocking forever on wait() (while some caller holds the process mutex)
    // is worse than a logged zombie the OS reaps on our exit. The retry loop
    // simply moves to the next port; the update path retries the install.
    match child.try_wait() {
      Ok(Some(_)) | Err(_) => {
        let _ = child.wait();
        #[cfg(target_os = "windows")]
        std::thread::sleep(Duration::from_millis(500));
      }
      Ok(None) => {
        log::error!(
          "Node child pid {} survived kill; NOT waiting (moving on, OS reaps on exit)",
          pid
        );
      }
    }
  } else {
    let _ = child.wait();
  }
}

/// Fast stale-PID cleanup: kill ONLY the PID we recorded in the last run,
/// and only after verifying it is actually a Node process.
///
/// The old implementation shelled out to PowerShell
/// (`Get-CimInstance Win32_Process` + `Get-NetTCPConnection`) on EVERY boot
/// and every port retry — 2-5s of black screen before the window even
/// exists. A pidfile kill is a single `taskkill /PID` (~50ms).
///
/// PID reuse guard: `node.pid` survives clean exits, so the recorded PID may
/// have been recycled by the OS for an unrelated process. On Windows we ask
/// `tasklist` for the image name first and only `taskkill` when it looks
/// like Node; otherwise we leave the process alone and drop the stale file.
/// Shared image-name predicate for the PID-reuse guard: exact `node` /
/// `node.exe`, plus the `node-<target-triple>[.exe]` sidecar form shipped by
/// provision-node-sidecar. Prefix-only on `node-` (with dash): a
/// whole-output substring would match "anode.exe" or a "node" CLI argument
/// of an unrelated program, and a bare starts_with("node") would match
/// "nodepad.exe". (Deliberately slightly wider than find_node_in_dir, which
/// additionally requires `.exe`-or-extensionless: for a kill-guard,
/// fail-closed identity with the dash namespaced form is the right trade —
/// see the triplet discussion at the call sites.)
fn is_node_image_name(literal: &str) -> bool {
  let n = literal.trim().to_ascii_lowercase();
  n == "node" || n == "node.exe" || n.starts_with("node-")
}

/// Verify a PID is actually a Node process before killing it (PID-reuse
/// guard). Parses the tasklist CSV's FIRST field (image name) and compares
/// with is_node_image_name — never a whole-output substring.
#[cfg(target_os = "windows")]
fn pid_is_node(pid: u32) -> bool {
  let mut cmd = Command::new("tasklist");
  cmd.args([
    "/FI",
    &format!("PID eq {}", pid),
    "/FO",
    "CSV",
    "/NH",
  ]);
  cmd.creation_flags(CREATE_NO_WINDOW);
  let out = match cmd.output() {
    Ok(o) => o,
    Err(_) => return false,
  };
  let text = String::from_utf8_lossy(&out.stdout);
  for line in text.lines() {
    // CSV shape: "node.exe","1234","..." — first quoted field is the image.
    let first = line.split(',').next().unwrap_or("").trim().trim_matches('"');
    if is_node_image_name(first) {
      return true;
    }
  }
  false
}

#[cfg(target_os = "linux")]
fn pid_is_node(pid: u32) -> bool {
  // Best-effort: read /proc/<pid>/comm where available (/proc comm
  // truncates to 15 chars, so a triplet binary shows as "node-x86_64-pc" —
  // the node- prefix arm covers that); unknown => refuse.
  let comm = std::fs::read_to_string(format!("/proc/{}/comm", pid)).unwrap_or_default();
  is_node_image_name(comm.trim())
}

/// macOS has no /proc — ask `ps` for the process name instead. Unknown or
/// unparseable => refuse to kill (a leaked stale Node is cheaper than
/// killing a stranger's process).
#[cfg(target_os = "macos")]
fn pid_is_node(pid: u32) -> bool {
  let out = match Command::new("ps")
    .args(["-p", &pid.to_string(), "-o", "comm="])
    .output()
  {
    Ok(o) => o,
    Err(_) => return false,
  };
  let name = String::from_utf8_lossy(&out.stdout);
  let base = name.trim().rsplit('/').next().unwrap_or("");
  is_node_image_name(base)
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
fn pid_is_node(_pid: u32) -> bool {
  false
}

fn kill_stale_pidfile(app_data_dir: &Path) {
  let pidfile = app_data_dir.join("node.pid");
  let raw = match std::fs::read_to_string(&pidfile) {
    Ok(s) => s,
    Err(_) => return,
  };
  let pid: u32 = match raw.trim().parse() {
    Ok(p) if p > 0 => p,
    _ => {
      log::warn!("node.pid is unparsable; dropping pidfile without killing");
      let _ = std::fs::remove_file(&pidfile);
      return;
    }
  };
  // Never kill ourselves or PID 0/1 — and don't leave the bogus pidfile
  // behind to be re-checked on every future boot.
  if pid == std::process::id() || pid <= 1 {
    log::warn!("node.pid holds {} (self/reserved); dropping pidfile without killing", pid);
    let _ = std::fs::remove_file(&pidfile);
    return;
  }
  if !pid_is_node(pid) {
    log::info!(
      "Stale node.pid holds {} but that process is not Node (or is gone); dropping pidfile without killing",
      pid
    );
    let _ = std::fs::remove_file(&pidfile);
    return;
  }
  #[cfg(target_os = "windows")]
  {
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
    cmd.creation_flags(CREATE_NO_WINDOW);
    // Best-effort: most boots have no stale process; silence the failure.
    let _ = cmd.status();
  }
  #[cfg(not(target_os = "windows"))]
  {
    let _ = Command::new("kill")
      .args(["-9", &pid.to_string()])
      .status();
  }
  let _ = std::fs::remove_file(&pidfile);
}

fn write_pidfile(app_data_dir: &Path, pid: u32) {
  let _ = std::fs::write(app_data_dir.join("node.pid"), pid.to_string());
}

/// Install-dir roots the running app lives under (bundled resources + exe
/// dir), normalized for comparison on a case-insensitive filesystem with
/// 8.3 short-vs-long aliases (see canonical_lower): a literal compare could
/// miss our own tree (false negative → skipped orphan) or, worse, miss our
/// own exe in the lock-probe exclusion (false positive → every update
/// aborted). The trailing separator keeps `...\HermOS IDE` from prefix-
/// matching a sibling like `...\HermOS IDE-old`.
///
/// PLUS every other registered HermOS install location (see
/// registered_install_dirs): two installs (e.g. %LocalAppData% default + a
/// manual C:\Apps one) share one pidfile but have separate trees, so an
/// orphan from install B is invisible to a sweep scoped to install A — while
/// NSIS upgrades B's registry-recorded location and hits B's locks. Without
/// the union, the probe passes on A, NSIS fails on B, and "quit and retry"
/// guidance can never clear.
#[cfg(target_os = "windows")]
fn install_dir_prefixes(app: &tauri::AppHandle) -> Vec<String> {
  fn prefix(p: &Path) -> String {
    let mut s = canonical_lower(p);
    if !s.ends_with('\\') && !s.ends_with('/') {
      s.push('\\');
    }
    s
  }
  let mut roots = Vec::new();
  if let Ok(d) = app.path().resource_dir() {
    roots.push(prefix(&d));
  }
  if let Ok(exe) = std::env::current_exe() {
    if let Some(parent) = exe.parent() {
      roots.push(prefix(parent));
    }
  }
  for dir in registered_install_dirs() {
    let p = prefix(&dir);
    if !roots.contains(&p) {
      roots.push(p);
    }
  }
  roots
}

/// InstallLocation of every registered "HermOS IDE" install (per-user +
/// machine uninstall hives). Parses `reg query` output with no new deps:
/// blocks are `KEY_PATH` lines followed by `Name  Type  Value` rows; a block
/// is kept when DisplayName matches (case-insensitive) with a non-empty
/// InstallLocation (surrounding quotes stripped — reg records them, e.g.
/// `"C:\Apps\HermOS IDE"`).
///
/// Best-effort: any failure yields an empty vec and the caller's own roots
/// still apply. Output is lossy-decoded (reg prints in the system codepage,
/// not UTF-8): non-ASCII install paths may miss and simply degrade to
/// own-roots coverage — never a wrong kill, since matching stays
/// prefix-scoped either way.
#[cfg(target_os = "windows")]
fn registered_install_dirs() -> Vec<PathBuf> {
  fn query_hive(hive: &str) -> Vec<PathBuf> {
    let mut cmd = Command::new("reg");
    cmd.args(["query", hive, "/s"]);
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = match cmd.output() {
      Ok(o) if o.status.success() => o,
      _ => return Vec::new(),
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut dirs = Vec::new();
    let mut display: Option<String> = None;
    let mut location: Option<String> = None;
    // Flush the completed key block: keep its location only for our app.
    let mut flush = |display: &mut Option<String>, location: &mut Option<String>| {
      if display
        .take()
        .is_some_and(|d| d.trim().eq_ignore_ascii_case("hermos ide"))
      {
        if let Some(loc) = location.take() {
          let loc = loc.trim().trim_matches('"').trim();
          if !loc.is_empty() {
            dirs.push(PathBuf::from(loc));
          }
        }
      } else {
        location.take();
      }
    };
    for line in text.lines() {
      if line.starts_with(' ') || line.starts_with('\t') || line.trim().is_empty() {
        // `Name    Type    Value` row: correlate the two values we need
        // within the current registry-key block.
        let cells: Vec<&str> = line.split_whitespace().collect();
        if cells.len() >= 3 {
          if cells[0].eq_ignore_ascii_case("displayname") {
            display = Some(cells[2..].join(" "));
          } else if cells[0].eq_ignore_ascii_case("installlocation") {
            location = Some(cells[2..].join(" "));
          }
        }
        continue;
      }
      // New `HIVE\...\key` block: flush the previous one first.
      flush(&mut display, &mut location);
    }
    flush(&mut display, &mut location);
    dirs
  }
  let mut dirs = query_hive(r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall");
  for dir in query_hive(r"HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall") {
    if !dirs.contains(&dir) {
      dirs.push(dir);
    }
  }
  dirs
}

/// Lowercased canonical form of a path for identity/prefix comparison.
/// Canonicalization resolves 8.3 short-vs-long aliases (`C:\PROGRA~1\…`
/// vs `C:\Program Files\…`) and lowercasing handles the case-insensitive
/// filesystem; both sides of every compare go through this, so aliases
/// agree. Falls back to the lowercased literal when canonicalization fails
/// (path vanished mid-walk) — callers treat a fallback mismatch as "not
/// ours", i.e. the safe side (skip, never kill / never mis-exclude).
#[cfg(target_os = "windows")]
fn canonical_lower(p: &Path) -> String {
  std::fs::canonicalize(p)
    .map(|c| c.to_string_lossy().to_ascii_lowercase())
    .unwrap_or_else(|_| p.to_string_lossy().to_ascii_lowercase())
}

/// Kill node.exe processes scoped to OUR install dirs. Update path only —
/// called from stop_node_sidecar, never from boot (boot stays on the ~50ms
/// pidfile kill; this CIM enumeration costs ~0.5-1s of cold PowerShell).
/// Returns true when at least one process was signalled. Best-effort: any
/// enumeration failure simply yields false — the pre-install lock probe
/// (check_install_locks) is the backstop that aborts before NSIS spawns.
///
/// Multi-instance guard: when ANOTHER live HermOS IDE instance is detected,
/// NOTHING is killed and false is returned. Killing its sidecar out from
/// under a sibling window (no single-instance guard exists) would leave that
/// window backend-less without warning; instead the lock probe sees the
/// sibling's files as still-locked and aborts with quit-all-windows
/// guidance — the case the probe was built for.
#[cfg(target_os = "windows")]
fn kill_scoped_orphan_nodes(app: &tauri::AppHandle) -> bool {
  let roots = install_dir_prefixes(app);
  if roots.is_empty() {
    return false;
  }
  let self_pid = std::process::id();
  // Our own image name (Cargo package `app` — the main binary is `app.exe`,
  // NOT productName-derived; a stale literal would blind sibling detection).
  // Used to recognize a sibling instance even if the product is renamed.
  let own_name: Option<String> = std::env::current_exe()
    .ok()
    .and_then(|exe| exe.file_name()?.to_str().map(|n| n.to_ascii_lowercase()));
  let mut cmd = Command::new("powershell");
  // WQL LIKE covers the `node-<target-triple>.exe` sidecar form shipped by
  // provision-node-sidecar (see find_bundled_node / is_node_image_name):
  // a live triple-suffixed orphan holds the same install-dir locks. The
  // install-dir path check below still scopes every kill — a user's own
  // Node outside our tree is never a candidate. Main-exe rows (`app.exe`
  // today, `HermOS IDE.exe` kept for a future rename) are enumerated in the
  // SAME query so the sibling check costs no extra spawn.
  cmd
    .args([
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe' OR Name LIKE 'node-%' OR Name LIKE 'agent-browser-%' OR Name = 'app.exe' OR Name = 'HermOS IDE.exe'\" | Select-Object Name,ProcessId,ExecutablePath | ConvertTo-Csv -NoTypeInformation",
    ])
    .creation_flags(CREATE_NO_WINDOW);
  let out = match cmd.output() {
    Ok(o) if o.status.success() => o,
    Ok(o) => {
      log::warn!("orphan sweep: CIM query failed ({})", o.status);
      return false;
    }
    Err(e) => {
      log::warn!("orphan sweep: powershell unavailable ({})", e);
      return false;
    }
  };
  let text = String::from_utf8_lossy(&out.stdout);
  // Partition first, kill second: a sibling instance vetoes every kill.
  struct Candidate {
    pid: u32,
    exe_display: String,
    exe_norm: String,
  }
  let mut nodes: Vec<Candidate> = Vec::new();
  let mut sibling_instances: u32 = 0;
  for line in text.lines().skip(1) {
    // CSV shape: "node.exe","1234","C:\...\node.exe" — ExecutablePath may be
    // empty (access denied) or contain commas, so split on the quoted
    // separator rather than bare commas.
    let line = line.trim();
    if line.is_empty() {
      continue;
    }
    let cells: Vec<&str> = line
      .strip_prefix('"')
      .and_then(|s| s.strip_suffix('"'))
      .map(|s| s.split("\",\"").collect())
      .unwrap_or_default();
    if cells.len() < 3 {
      continue;
    }
    let name = cells[0].trim().to_ascii_lowercase();
    let pid: u32 = match cells[1].trim().parse() {
      Ok(p) => p,
      Err(_) => continue,
    };
    if pid <= 1 || pid == self_pid {
      continue;
    }
    // Any remaining process carrying our own image name is a SIBLING
    // instance (self was excluded above): count it so the sweep stands
    // down. The literals cover the current_exe-unknown edge and a future
    // rename; both are path-scoped (another vendor's app.exe outside our
    // tree must never veto — nor be killed — while a same-named binary
    // inside it is unambiguously ours).
    // Normalize through canonical_lower like the roots: CIM may report an
    // 8.3 short path while roots are long-form (or differ in case) — a
    // literal compare would skip a genuine orphan. Normalization failure
    // falls back to the literal and simply misses (safe side: never kill).
    let exe_norm = canonical_lower(Path::new(cells[2].trim()));
    let under_ours = roots.iter().any(|r| exe_norm.starts_with(r));
    let is_sibling = (own_name.as_ref().is_some_and(|own| name == *own)
      || name == "hermos ide.exe"
      || name == "app.exe")
      && under_ours;
    if is_sibling {
      sibling_instances += 1;
      continue;
    }
    // Node sidecars and agent-browser daemons both live under our install
    // tree; a daemon orphaned by a killed/crashed instance keeps profile
    // sockets bound to a dead CDP port (clients then EOF). Same path scope.
    if is_node_image_name(cells[0].trim()) || name.starts_with("agent-browser-") {
      nodes.push(Candidate {
        pid,
        exe_display: cells[2].trim().to_string(),
        exe_norm,
      });
    }
  }
  if sibling_instances > 0 {
    log::info!(
      "orphan sweep: {} other HermOS IDE instance(s) alive — skipping kills, lock probe will abort with quit-all-windows guidance",
      sibling_instances
    );
    return false;
  }
  let mut killed_any = false;
  for node in nodes {
    // exe_norm was computed at partition time (same normalization, no
    // re-walk). Empty display (denied ExecutablePath) normalizes to "" and
    // simply misses — safe side: never kill.
    if node.exe_display.trim().is_empty() || !roots.iter().any(|r| node.exe_norm.starts_with(r)) {
      continue;
    }
    log::info!(
      "orphan sweep: taskkill pid {} under install dir ({})",
      node.pid,
      node.exe_display
    );
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &node.pid.to_string(), "/T", "/F"]);
    cmd.creation_flags(CREATE_NO_WINDOW);
    // success(), not is_ok(): spawning taskkill is not killing — a pid-exit
    // race that taskkill reports as failure must not count as stopped.
    if cmd.status().is_ok_and(|s| s.success()) {
      killed_any = true;
    }
  }
  killed_any
}

/// Collect the install-dir files NSIS must be able to replace that are also
/// the ones a live sidecar holds: the node binary itself (running = locked)
/// plus native modules (`*.node` stay memory-mapped while loaded — e.g. the
/// prisma query engine). Bounded walk (depth + file caps) so a large install
/// dir cannot stall the update flow.
#[cfg(target_os = "windows")]
fn collect_lock_probe_targets(roots: &[PathBuf]) -> Vec<PathBuf> {
  const MAX_DEPTH: usize = 10;
  const MAX_FILES: usize = 5000;
  let mut targets = Vec::new();
  let mut stack: Vec<(PathBuf, usize)> = roots.iter().map(|r| (r.clone(), 0)).collect();
  let mut seen: usize = 0;
  while let Some((dir, depth)) = stack.pop() {
    // Depth overflow skips only this subtree (continue): breaking here would
    // discard shallower branches still waiting on the stack and could hide
    // a locked node.exe / *.node elsewhere. Only the global file cap breaks.
    if depth > MAX_DEPTH {
      continue;
    }
    if seen > MAX_FILES {
      break;
    }
    let entries = match std::fs::read_dir(&dir) {
      Ok(e) => e,
      Err(_) => continue,
    };
    for entry in entries.flatten() {
      seen += 1;
      if seen > MAX_FILES {
        break;
      }
      let path = entry.path();
      if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
        stack.push((path, depth + 1));
        continue;
      }
      let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
      // Same identity as find_bundled_node (plain `node[.exe]` plus the
      // `node-<target-triple>[.exe]` sidecar form) plus loaded native
      // modules — a triple-suffixed orphan holds identical locks.
      let is_node_bin = name == "node.exe"
        || name == "node"
        || (name.starts_with("node-") && (name.ends_with(".exe") || !name.contains('.')));
      if is_node_bin || name.ends_with(".node") {
        targets.push(path);
      }
    }
  }
  targets
}

/// True when another process holds `path` open in a way that blocks
/// replacement. Probe = open-for-write WITHOUT truncate/create: success is
/// closed immediately and modifies nothing; a Windows sharing violation
/// (OS error 32: running exe, memory-mapped DLL) is the lock signal. Any
/// other error (gone, ACL) is NOT our signal — NSIS fails differently there
/// and the install retries stay the backstop for those.
#[cfg(target_os = "windows")]
fn is_write_locked(path: &Path) -> bool {
  const ERROR_SHARING_VIOLATION: i32 = 32;
  match std::fs::OpenOptions::new().write(true).open(path) {
    Ok(_) => false,
    Err(e) => e.raw_os_error() == Some(ERROR_SHARING_VIOLATION),
  }
}

/// Tauri command: report install-dir files the updater's NSIS step must
/// replace that are currently locked for writing (live sidecar / loaded
/// native modules). The frontend calls this AFTER stop_node_sidecar and
/// BEFORE install(): a non-empty list means install() would drive straight
/// into NSIS "Error opening file for writing" dialogs, so the UI aborts
/// early with quit-first guidance instead of spawning a doomed installer.
///
/// Our own running exe is excluded (always locked — replacing it is the
/// installer's job once we exit). Non-Windows returns an empty list: without
/// mandatory locking, in-use replacement works there by OS design, and the
/// same write-open probe would trivially succeed.
#[tauri::command]
fn check_install_locks(app: tauri::AppHandle) -> Result<Vec<String>, String> {
  #[cfg(not(target_os = "windows"))]
  {
    let _ = app;
    return Ok(Vec::new());
  }
  #[cfg(target_os = "windows")]
  {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(d) = app.path().resource_dir() {
      roots.push(d);
    }
    if let Ok(exe) = std::env::current_exe() {
      if let Some(parent) = exe.parent() {
        roots.push(parent.to_path_buf());
      }
    }
    // All registered locations, not just ours: NSIS upgrades the
    // registry-recorded location, which may be a different install than the
    // one running this updater (see install_dir_prefixes).
    for dir in registered_install_dirs() {
      if !roots.contains(&dir) {
        roots.push(dir);
      }
    }
    let own_exe = std::env::current_exe().ok();
    // Own-exe identities, both raw and canonicalized: if EITHER form of a
    // target matches EITHER form of our exe, it is us. Missing the exclusion
    // reports our own running image as locked on EVERY update (sharing
    // violation 32, like any running image) and permanently aborts
    // auto-update — so err toward excluding on any alias agreement.
    let own_ids: Vec<String> = own_exe
      .as_ref()
      .map(|exe| {
        let raw = exe.to_string_lossy().to_ascii_lowercase();
        let canon = canonical_lower(exe);
        if canon == raw {
          vec![raw]
        } else {
          vec![raw, canon]
        }
      })
      .unwrap_or_default();
    // Seed the exact sidecar binary first (find_bundled_node covers plain
    // AND triple-suffixed forms): the bounded walk below can hit its file
    // cap inside `.next-build/standalone` before reaching it, and the node
    // binary is the single most probative lock signal.
    let mut targets: Vec<PathBuf> = Vec::new();
    if let Some(node) = find_bundled_node(&app) {
      targets.push(node);
    }
    for walked in collect_lock_probe_targets(&roots) {
      if !targets.contains(&walked) {
        targets.push(walked);
      }
    }
    let mut locked: Vec<String> = Vec::new();
    for target in targets {
      if locked.len() >= 12 {
        break;
      }
      let target_raw = target.to_string_lossy().to_ascii_lowercase();
      let target_canon = canonical_lower(&target);
      if own_ids
        .iter()
        .any(|o| *o == target_raw || *o == target_canon)
      {
        continue;
      }
      if is_write_locked(&target) {
        locked.push(target.to_string_lossy().into_owned());
      }
    }
    if !locked.is_empty() {
      log::warn!("pre-install lock probe: {} file(s) still locked", locked.len());
      for p in &locked {
        log::warn!("  locked: {}", p);
      }
    }
    Ok(locked)
  }
}

/// Bounded wait for a legacy install dir to disappear. NSIS uninstalls run
/// detached — the spawned uninstaller exits immediately and the real removal
/// continues from a %TEMP% copy — so callers must poll instead of waiting on
/// the child process.
#[cfg(target_os = "windows")]
const LEGACY_UNINSTALL_WAIT: std::time::Duration = std::time::Duration::from_secs(90);

/// Directories where legacy NSIS / MSI builds of HermOS IDE were installed.
#[cfg(target_os = "windows")]
fn legacy_install_dirs() -> Vec<PathBuf> {
  let mut dirs = Vec::new();
  if let Ok(local) = std::env::var("LOCALAPPDATA") {
    dirs.push(PathBuf::from(&local).join("Programs").join("HermOS IDE"));
    dirs.push(PathBuf::from(&local).join("Programs").join("hermos-ide"));
  }
  if let Ok(prog_files) = std::env::var("ProgramFiles") {
    dirs.push(PathBuf::from(&prog_files).join("HermOS IDE"));
  }
  dirs
}

/// True when `child` is inside `parent`. Both sides go through canonical_lower
/// so 8.3 aliases and casing agree; the trailing separator prevents
/// `HermOS IDE2` from matching under `HermOS IDE`.
#[cfg(target_os = "windows")]
fn path_is_under_legacy(child: &Path, parent: &Path) -> bool {
  let mut prefix = canonical_lower(parent);
  if !prefix.ends_with('\\') {
    prefix.push('\\');
  }
  canonical_lower(child).starts_with(&prefix)
}

/// Extract the MSI product GUID from an UninstallString like
/// `MsiExec.exe /I{GUID}` / `MsiExec.exe /X{GUID}`.
#[cfg(target_os = "windows")]
fn extract_msi_guid(uninstall_string: &str) -> Option<String> {
  let start = uninstall_string.find('{')?;
  let end = start + uninstall_string[start..].find('}')?;
  let guid = &uninstall_string[start + 1..end];
  let valid = guid.len() == 36 && guid.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
  if valid {
    Some(guid.to_ascii_lowercase())
  } else {
    None
  }
}

/// Executable paths of all running processes (CIM enumeration, ~0.5-1s —
/// this sweep runs on a background thread, never on the boot path).
#[cfg(target_os = "windows")]
fn running_process_paths() -> Vec<String> {
  let mut cmd = Command::new("powershell");
  cmd.args([
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Get-CimInstance Win32_Process | ForEach-Object { $_.ExecutablePath }",
  ]);
  cmd.creation_flags(CREATE_NO_WINDOW);
  let out = match cmd.output() {
    Ok(o) => o,
    Err(_) => return Vec::new(),
  };
  String::from_utf8_lossy(&out.stdout)
    .lines()
    .map(|l| l.trim().to_string())
    .filter(|l| !l.is_empty())
    .collect()
}

/// True while ANY process runs from a legacy install dir — uninstalling under
/// it would hit in-use files and leave debris. Scoped by canonical path
/// prefix (under_ours discipline), never by image name alone.
#[cfg(target_os = "windows")]
fn legacy_app_running(legacy_dirs: &[PathBuf]) -> bool {
  running_process_paths().iter().any(|p| {
    let path = PathBuf::from(p);
    legacy_dirs.iter().any(|dir| path_is_under_legacy(&path, dir))
  })
}

/// Poll until `dir` disappears. Bounded — a stuck uninstaller must not hang
/// the sweep thread.
#[cfg(target_os = "windows")]
fn wait_for_dir_removal(dir: &Path, timeout: std::time::Duration) -> bool {
  let deadline = std::time::Instant::now() + timeout;
  loop {
    if !dir.exists() {
      return true;
    }
    if std::time::Instant::now() >= deadline {
      return !dir.exists();
    }
    std::thread::sleep(std::time::Duration::from_millis(500));
  }
}

#[cfg(target_os = "windows")]
fn run_silent_uninstaller(path: &Path) {
  log::info!("Running silent legacy uninstall: {:?}", path);
  let mut cmd = Command::new(path);
  cmd.arg("/S");
  cmd.creation_flags(CREATE_NO_WINDOW);
  let _ = cmd.status();
}

#[cfg(target_os = "windows")]
fn run_silent_msi_uninstall(guid: &str) {
  log::info!("Running silent MSI uninstall for product {{{}}}", guid);
  let mut cmd = Command::new("msiexec.exe");
  cmd.args(["/x", &format!("{{{}}}", guid), "/qn", "/norestart"]);
  cmd.creation_flags(CREATE_NO_WINDOW);
  let _ = cmd.status();
}

/// Uninstall strings registered under HKCU for HermOS products. Per-machine
/// (HKLM) entries are deliberately NOT touched: silently removing them needs
/// elevation, and a hidden UAC prompt on first Store boot is worse than a
/// leftover that gets reported and skipped.
#[cfg(target_os = "windows")]
fn registered_hkcu_uninstall_strings() -> Vec<String> {
  let script = r#"
    Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
      Where-Object { ($_.DisplayName -like '*HermOS IDE*' -or $_.PSChildName -like '*hermos.ide*') -and $_.UninstallString } |
      ForEach-Object { $_.UninstallString }
  "#;
  let mut cmd = Command::new("powershell");
  cmd.args(["-NoProfile", "-NonInteractive", "-Command", script]);
  cmd.creation_flags(CREATE_NO_WINDOW);
  let out = match cmd.output() {
    Ok(o) => o,
    Err(_) => return Vec::new(),
  };
  String::from_utf8_lossy(&out.stdout)
    .lines()
    .map(|l| l.trim().to_string())
    .filter(|l| !l.is_empty())
    .collect()
}

/// Sweep and silently uninstall legacy NSIS / MSI installations of HermOS IDE
/// when running as a modern Microsoft Store / packaged app.
///
/// Ensures old standalone binaries are cleanly uninstalled and obsolete shortcuts
/// removed, leaving only the Microsoft Store app. User data in %APPDATA%/com.hermos.ide
/// (SQLite DB, workspaces, chat history) is strictly preserved.
#[cfg(target_os = "windows")]
fn sweep_legacy_installations(app: &tauri::AppHandle) {
  let app_data_dir = match app.path().app_data_dir() {
    Ok(d) => d,
    Err(_) => return,
  };
  let marker = app_data_dir.join(".legacy_uninstalled");
  if marker.exists() {
    return;
  }

  let legacy_dirs = legacy_install_dirs();

  // Safety check: NEVER run a legacy uninstall while executing from a legacy
  // installation directory (defense in depth — only Store builds ship the
  // sweep today, but the guard must not depend on that).
  if let Ok(current_exe) = std::env::current_exe() {
    if legacy_dirs
      .iter()
      .any(|dir| path_is_under_legacy(&current_exe, dir))
    {
      log::info!("Running from a legacy install directory; skipping legacy sweep.");
      return;
    }
  }

  // A running legacy instance holds its install dir locked; uninstalling
  // under it would fail mid-file and leave debris. Skip (no marker) so the
  // next boot retries once the old instance is closed.
  if legacy_app_running(&legacy_dirs) {
    log::info!("A legacy HermOS IDE instance is still running; skipping legacy sweep this boot.");
    return;
  }

  // 1. NSIS uninstallers living inside the known install dirs. Each is
  //    followed by a bounded wait for the directory to vanish — the registry
  //    sweep below must not race an in-flight uninstall (double uninstall,
  //    purge-vs-uninstaller file races).
  for dir in &legacy_dirs {
    let entries = match std::fs::read_dir(dir) {
      Ok(entries) => entries,
      Err(_) => continue,
    };
    let uninstallers: Vec<PathBuf> = entries
      .flatten()
      .map(|e| e.path())
      .filter(|p| {
        let name = p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase());
        match name {
          Some(n) => n.starts_with("uninstall ") && n.ends_with(".exe"),
          None => false,
        }
      })
      .collect();
    for uninstaller in uninstallers {
      run_silent_uninstaller(&uninstaller);
      wait_for_dir_removal(dir, LEGACY_UNINSTALL_WAIT);
    }
  }

  // 2. Registry-registered per-user uninstallers (MSI or NSIS at custom
  //    paths). Uninstallers are executed from Rust — never inside the
  //    PowerShell script — so quoting and wait semantics stay in one place.
  for uninstall_string in registered_hkcu_uninstall_strings() {
    if let Some(guid) = extract_msi_guid(&uninstall_string) {
      run_silent_msi_uninstall(&guid);
    } else {
      let cleaned = uninstall_string.trim_matches('"').trim();
      let path = PathBuf::from(cleaned);
      // HKCU is user-writable: never execute a registry-supplied path
      // blindly. Only run uninstallers that sit inside a known legacy
      // install directory and carry the NSIS uninstaller name — anything
      // else (a planted key pointing at an arbitrary exe, a custom path)
      // is logged and skipped.
      let name_ok = path
        .file_name()
        .map(|n| {
          let lower = n.to_string_lossy().to_ascii_lowercase();
          lower.starts_with("uninstall ") && lower.ends_with(".exe")
        })
        .unwrap_or(false);
      if path.is_file()
        && name_ok
        && legacy_dirs.iter().any(|dir| path_is_under_legacy(&path, dir))
      {
        run_silent_uninstaller(&path);
      } else if path.is_file() {
        log::info!(
          "Skipping registry uninstaller outside known legacy dirs: {:?}",
          path
        );
      }
    }
  }
  for dir in &legacy_dirs {
    if dir.exists() {
      wait_for_dir_removal(dir, LEGACY_UNINSTALL_WAIT);
    }
  }

  // 3. Fallback purge for directories the uninstallers left behind.
  for dir in &legacy_dirs {
    if dir.exists() {
      log::info!("Purging leftover legacy install dir: {:?}", dir);
      let _ = std::fs::remove_dir_all(dir);
    }
  }

  // 4. Stale legacy shortcuts from Desktop and Start Menu.
  if let Ok(profile) = std::env::var("USERPROFILE") {
    let desktop_lnk = PathBuf::from(&profile).join("Desktop").join("HermOS IDE.lnk");
    if desktop_lnk.exists() {
      let _ = std::fs::remove_file(&desktop_lnk);
    }
  }
  if let Ok(app_data) = std::env::var("APPDATA") {
    let sm_lnk = PathBuf::from(&app_data)
      .join("Microsoft")
      .join("Windows")
      .join("Start Menu")
      .join("Programs")
      .join("HermOS IDE.lnk");
    if sm_lnk.exists() {
      let _ = std::fs::remove_file(&sm_lnk);
    }
  }

  // The marker is the "never retry" record — only write it when the cleanup
  // actually finished, so a failed uninstall (locked files, missing
  // elevation) is retried on the next boot instead of being lost forever.
  let remaining: Vec<&PathBuf> = legacy_dirs.iter().filter(|d| d.exists()).collect();
  if remaining.is_empty() {
    let _ = std::fs::write(&marker, "cleaned");
    log::info!("Legacy installation cleanup finished.");
  } else {
    log::warn!(
      "Legacy cleanup incomplete; leftovers {:?} — retrying on next boot.",
      remaining
    );
  }
}

#[cfg(not(target_os = "windows"))]
fn sweep_legacy_installations(_app: &tauri::AppHandle) {}

struct NodeProcess(Mutex<Option<Child>>);
pub(crate) struct SplashBackendUrl(Mutex<Option<String>>);

/// Per-boot instance token, shared so the WebView can fetch it via IPC and
/// echo it back on API requests (the server enforces it when set). Mirrors
/// the `HERMOS_INSTANCE_TOKEN` env handed to the Node sidecar.
pub(crate) struct InstanceToken(Mutex<Option<String>>);

/// The booted sidecar's port once boot stored it — the main-window
/// navigation gate pins http(s) navigations to it so other loopback services
/// can never occupy the shell window and inherit its IPC capability grant.
pub(crate) fn backend_expected_port(app: &tauri::AppHandle) -> Option<u16> {
  let url_str = app
    .try_state::<SplashBackendUrl>()?
    .0
    .lock()
    .unwrap_or_else(|e| e.into_inner())
    .clone()?;
  tauri::Url::parse(&url_str).ok()?.port()
}

/// Build the ordered backend document URLs the main WebView navigates to.
///
/// macOS WKWebView/CFNetwork can route plain-HTTP requests to `127.0.0.1`
/// through the system proxy when one is active, and ATS exception domains do
/// not match IP literals; bare `localhost` is exempt from the system proxy and
/// is a valid ATS exception domain. The Node server stays bound to
/// `127.0.0.1`; WebKit resolves `localhost` to loopback and connects over
/// IPv4. Other platforms keep the IP literal first and use `localhost` as the
/// fallback host.
pub(crate) fn backend_webview_urls(port: u16, version: &str, target_os: &str) -> [String; 2] {
  let (primary_host, fallback_host) = if target_os == "macos" {
    ("localhost", "127.0.0.1")
  } else {
    ("127.0.0.1", "localhost")
  };
  let primary_base = format!("http://{}:{}", primary_host, port);
  let fallback_base = format!("http://{}:{}", fallback_host, port);
  [
    format!(
      "{}/?v={}",
      primary_base.trim_end_matches('/'),
      version
    ),
    format!(
      "{}/?v={}",
      fallback_base.trim_end_matches('/'),
      version
    ),
  ]
}

/// Tauri command: returns the ready backend URL once the sidecar is booted, so
/// `splash.html` can immediately redirect via `window.location.replace(...)`
/// if ever reached on initial load race or history back-navigation.
#[tauri::command]
fn get_backend_url(app: tauri::AppHandle) -> Option<String> {
  app
    .try_state::<SplashBackendUrl>()
    .and_then(|s| s.0.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

/// Tauri command: returns the per-boot instance token so the WebView can
/// attach it to API requests (`x-hermos-instance-token`). The server refuses
/// untoken'd requests when `HERMOS_INSTANCE_TOKEN` is set, so this is the
/// only channel through which the legitimate client proves its identity.
#[tauri::command]
fn get_instance_token(app: tauri::AppHandle) -> Option<String> {
  app
    .try_state::<InstanceToken>()
    .and_then(|s| s.0.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

/// Background boot: spawn the Node sidecar, wait for /api/health with the
/// instance token, then navigate the splash window to the real app.
///
/// Runs off the Tauri setup thread so the splash window paints in
/// milliseconds. Warmup (`/api/auth/me`) happens AFTER navigation so the
/// user sees the IDE shell while the DB provisions, instead of staring at
/// a black screen.
fn boot_backend_and_navigate(app_handle: tauri::AppHandle) {
  let instance_token = match server::generate_instance_token() {
    Ok(t) => t,
    Err(msg) => fail_startup(&app_handle, &msg),
  };

  let app_data_dir = app_handle.path().app_data_dir().unwrap_or_else(|_| {
    let fallback = std::env::var("APPDATA")
      .or_else(|_| std::env::var("HOME"))
      .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(&fallback).join("com.hermos.ide")
  });
  if let Err(e) = std::fs::create_dir_all(&app_data_dir) {
    log::warn!("Failed to create app data dir {:?}: {}", app_data_dir, e);
  }

  // One cheap pidfile kill — NOT the old PowerShell full-system sweep.
  kill_stale_pidfile(&app_data_dir);

  let enc_key = match server::resolve_encryption_key(&app_data_dir) {
    Ok(k) => k,
    Err(msg) => fail_startup(&app_handle, &msg),
  };

  let server_path = match server::resolve_server_bundle_path(&app_handle) {
    Some(p) if p.exists() => p,
    _ => fail_startup(
      &app_handle,
      "Server bundle (server.js) not found in resource directory. Installation may be corrupted.",
    ),
  };
  // Always log the resolved bundle: when boot fails, this line (not the
  // Node log alone) tells us WHICH server.js was spawned.
  log::info!("Server bundle at {:?}", server_path);

  let bundled_node = find_bundled_node(&app_handle);

  // Prefer the last working port (warm boot = zero scan), then env override,
  // then a fresh scan. The cached port is advisory — busy means next port.
  let (initial_port, port_from_env) = server::resolve_initial_port(&app_data_dir).unwrap_or_else(|| {
    fail_startup(
      &app_handle,
      "No free loopback port in 3001..=3999. Close the conflicting process and restart.",
    )
  });

  let host_str = "127.0.0.1";
  let mut active_port = initial_port;
  let mut server_ready = false;
  let mut final_server_url = String::new();

  let node_log_path = app_data_dir.join("node-debug.log");
  // Rotate an oversized log instead of appending forever: the sidecar's
  // stdout/stderr share this handle for the whole session.
  const NODE_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
  if let Ok(meta) = std::fs::metadata(&node_log_path) {
    if meta.len() > NODE_LOG_MAX_BYTES {
      let _ = std::fs::rename(&node_log_path, app_data_dir.join("node-debug.log.1"));
    }
  }
  let node_log_file = std::fs::OpenOptions::new()
    .create(true)
    .append(true)
    .open(&node_log_path)
    .map_err(|e| log::warn!("Could not open node-debug.log: {}", e))
    .ok();
  if let Some(ref f) = node_log_file {
    use std::io::Write as _;
    let _ = writeln!(
      &mut &*f,
      "--- HermOS boot at {:?} ---",
      std::time::SystemTime::now()
    );
  }

  // 3 attempts max (was 5 with 150ms sleeps + 12s polls each). The desktop
  // /api/health skips the DB so a healthy Node answers in <200ms; a slow
  // tick almost always means EADDRINUSE/crash, so fail fast to the next port.
  for retry_attempt in 0..3 {
    if active_port > PORT_RANGE_END {
      break;
    }
    let current_port = active_port;
    let port_str = current_port.to_string();
    let server_url = format!("http://127.0.0.1:{}", current_port);
    let check_addr = format!("127.0.0.1:{}", current_port);

    log::info!(
      "Attempt {}/3: Spawning Next.js server on port {}...",
      retry_attempt + 1,
      current_port
    );

    let mut cmd = if let Some(ref p) = bundled_node {
      log::info!("Using bundled Node sidecar at {:?}", p);
      Command::new(p)
    } else {
      log::warn!("Bundled Node sidecar not found; falling back to system `node` on PATH");
      Command::new("node")
    };

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    // IMPORTANT for updates: run with CWD OUTSIDE the install dir.
    // The old code used `current_dir(server_dir)` inside the install tree,
    // so Windows held a CWD lock on the install dir and the updater could
    // not replace files (`_up` lock error). server.js resolves its assets
    // relative to its own location, and prisma/migrations resolve via
    // __dirname walk, so app-data CWD is safe.
    cmd.current_dir(&app_data_dir);
    cmd.arg(&server_path);
    cmd.env("PORT", &port_str);
    cmd.env("HOSTNAME", host_str);
    cmd.env("NODE_ENV", "production");
    cmd.env("NEXT_TELEMETRY_DISABLED", "1");
    cmd.env("HERMOS_DESKTOP", "true");
    cmd.env("HERMOS_DESKTOP_PORT_RANGE_START", PORT_RANGE_START.to_string());
    cmd.env("HERMOS_DESKTOP_PORT_RANGE_END", PORT_RANGE_END.to_string());
    let db_dir = app_data_dir.join("db");
    if let Err(e) = std::fs::create_dir_all(&db_dir) {
      log::warn!("Failed to create db directory {:?}: {}", db_dir, e);
    }
    let db_path = db_dir.join("hermos.db");
    let database_url = format!("file:{}", db_path.to_string_lossy().replace('\\', "/"));
    cmd.env("DATABASE_URL", &database_url);
    cmd.env(
      "HERMOS_APP_DATA_DIR",
      app_data_dir.to_string_lossy().as_ref(),
    );
    cmd.env("ENCRYPTION_KEY", &enc_key);
    cmd.env("HERMOS_INSTANCE_TOKEN", &instance_token);
    // Publish the token to the WebView side via IPC so the frontend can attach
    // it to API requests (enforced server-side when set — see helpers.ts).
    if let Some(state) = app_handle.try_state::<InstanceToken>() {
      *state.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(instance_token.clone());
    }
    if let Some(cdp_port) = browser_webview::cdp_port() {
      cmd.env("HERMOS_WEBVIEW_CDP_PORT", cdp_port.to_string());
    }

    // Open the log ONCE per boot (append) so attempt 2/3 never truncate the
    // crash evidence from attempt 1. `node_log_file` is created before the
    // retry loop; each attempt clones the handle.
    if let Some(f) = node_log_file.as_ref().and_then(|f| f.try_clone().ok()) {
      if let Ok(err_f) = f.try_clone() {
        cmd.stdout(std::process::Stdio::from(f));
        cmd.stderr(std::process::Stdio::from(err_f));
      }
    }

    // true = server may come up on this port; false = move to the next port.
    // (Named bool, not an enum: the only question the loop asks is advance
    // vs poll. A missing binary fails fast via fail_startup below instead.)
    let spawned: bool = match cmd.spawn() {
      Ok(child) => {
        let pid = child.id();
        write_pidfile(&app_data_dir, pid);
        if let Some(state) = app_handle.try_state::<NodeProcess>() {
          *state.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
        }
        log::info!("Node process spawned successfully for port {}", current_port);
        true
      }
      Err(err) => {
        log::error!("Failed to spawn Node process on port {}: {}", current_port, err);
        if err.kind() == std::io::ErrorKind::NotFound {
          // Deterministic (missing binary), not a port conflict — retrying
          // the next port cannot help.
          fail_startup(
            &app_handle,
            &format!(
              "Could not launch the bundled Node.js runtime ({}) and no system `node` is on PATH. Reinstall the app.",
              err
            ),
          );
        }
        false
      }
    };

    if !spawned {
      if active_port >= PORT_RANGE_END {
        break;
      }
      active_port += 1;
      continue;
    }

    // Poll until the server answers HTTP 200 with instance token.
    // 50ms ticks x 80 = 4s max per port (was 100ms x 120 = 12s).
    for wait_tick in 0..80 {
      std::thread::sleep(Duration::from_millis(50));
      if server::server_reachable_with_token(&check_addr, &instance_token) {
        server_ready = true;
        final_server_url = server_url.clone();
        log::info!(
          "Server verified ready and authenticated on {} after {}ms",
          server_url,
          (wait_tick + 1) * 50
        );
        break;
      }

      // Check if Node process crashed prematurely (guard scoped so the
      // mutex is never held across the poll loop's 80 ticks by waiters).
      let crashed: Option<std::process::ExitStatus> = {
        if let Some(state) = app_handle.try_state::<NodeProcess>() {
          let mut slot = state.0.lock().unwrap_or_else(|e| e.into_inner());
          match slot.as_mut().map(|c| c.try_wait()) {
            Some(Ok(Some(s))) => Some(s),
            _ => None,
          }
        } else {
          None
        }
      };
      if let Some(status) = crashed {
        log::warn!(
          "Node process exited with status {} on port {} (port conflict or crash); retrying next port...",
          status,
          current_port
        );
        break;
      }
    }

    if server_ready {
      break;
    } else {
      // Short guard again: take, then kill outside the lock.
      let child = if let Some(state) = app_handle.try_state::<NodeProcess>() {
        state.0.lock().unwrap_or_else(|e| e.into_inner()).take()
      } else {
        None
      };
      if let Some(mut child) = child {
        kill_node_child(&mut child);
      }
      if active_port >= PORT_RANGE_END {
        break;
      }
      active_port += 1;
    }
  }

  if !server_ready {
    let log_path = app_data_dir.join("node-debug.log");
    // Bounded tail read: the log can be megabytes large, and the old
    // read_to_string loaded the whole file just to show 40 lines.
    let tail = read_file_tail(&log_path, 256 * 1024)
      .map(|s| {
        let lines: Vec<&str> = s.lines().collect();
        let start = lines.len().saturating_sub(40);
        lines[start..].join("\n")
      })
      .unwrap_or_else(|_| "(no node-debug.log)".to_string());
    fail_startup(
      &app_handle,
      &format!(
        "HermOS backend server failed to start.\n\nNode log ({}):\n{}",
        log_path.display(),
        tail
      ),
    );
  }

  // Don't persist an ephemeral HERMOS_DESKTOP_PORT override — it would defeat
  // the warm-boot cache on the next run.
  if !port_from_env {
    server::save_cached_port(&app_data_dir, active_port);
  }

  // Navigate the already-visible splash window to the real app.
  // Dismiss race: the user may close the splash mid-boot (after spawn,
  // before navigate). Then the window is gone — exit the thread silently
  // instead of fail_startup (which would pop a native dialog on a dead app
  // and sleep 8s before exit).
  if let Some(window) = app_handle.get_webview_window("main") {
    // Version-tag the document URL (?v=X.Y.Z) so WebView2 / Chromium never
    // serves a stale cached HTML shell from a prior version across app updates.
    let [primary_url, fallback_url] = backend_webview_urls(
      active_port,
      env!("CARGO_PKG_VERSION"),
      std::env::consts::OS,
    );
    let primary: tauri::Url = match primary_url.parse() {
      Ok(u) => u,
      Err(e) => {
        kill_managed_child(&app_handle);
        fail_startup(&app_handle, &format!("Backend URL is invalid ({}); cannot display the app.", e));
      }
    };
    let fallback: tauri::Url = match fallback_url.parse() {
      Ok(u) => u,
      Err(e) => {
        kill_managed_child(&app_handle);
        fail_startup(&app_handle, &format!("Backend fallback URL is invalid ({}); cannot display the app.", e));
      }
    };
    if let Some(state) = app_handle.try_state::<SplashBackendUrl>() {
      *state.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(primary_url.clone());
    }
    // Prefer replacing splash.html in WebView history so Back/Mouse4/Alt+Left
    // cannot return to splash.html; skip eval/navigate when splash already
    // started the redirect via `get_backend_url`, and only fall back to
    // `window.navigate(url)` if navigation never started.
    let nav_flag = app_handle
      .try_state::<window::SplashNavState>()
      .map(|s| s.flag());
    let commit_flag = app_handle
      .try_state::<window::SplashNavState>()
      .map(|s| s.commit_flag());
    let already_navigating = nav_flag
      .as_ref()
      .is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire));
    let used_native_navigate = if already_navigating {
      log::info!("Splash already navigating to {}; skipping duplicate redirect", primary_url);
      false
    } else if !window::replace_splash_location(&window, &primary_url, nav_flag.as_deref()) {
      log::warn!("Splash location.replace did not start navigation to {}; falling back to window.navigate", primary_url);
      if let Err(e) = window.navigate(primary.clone()) {
        kill_managed_child(&app_handle);
        fail_startup(
          &app_handle,
          &format!("Backend is ready but the window could not navigate: {}", e),
        );
      }
      log::info!("Window navigated to {} (fallback)", primary_url);
      true
    } else {
      log::info!("Window navigated to {}", primary_url);
      false
    };

    // A navigation the WebView policy accepts can still be refused before
    // commit with no error event (e.g. macOS system proxy intercepting
    // loopback HTTP, or ATS refusing the host), leaving the splash up forever.
    // Verify the backend document committed, retry natively, then try the
    // alternate loopback host before surfacing the failure.
    if let Some(commit_flag) = commit_flag {
      let wait_for_commit = || {
        window::wait_for_backend_commit(
          &commit_flag,
          Duration::from_secs(8),
          Duration::from_millis(50),
        )
      };
      let mut committed = wait_for_commit();
      if !committed && !used_native_navigate && app_handle.get_webview_window("main").is_some() {
        log::warn!(
          "Splash redirect to {} never committed; retrying with native window.navigate",
          primary_url
        );
        if let Err(e) = window.navigate(primary.clone()) {
          log::warn!("Native fallback navigation failed: {}", e);
        } else {
          committed = wait_for_commit();
        }
      }
      if !committed && app_handle.get_webview_window("main").is_some() {
        log::warn!(
          "Navigation to {} never committed; retrying with alternate loopback host {}",
          primary_url,
          fallback_url
        );
        if let Err(e) = window.navigate(fallback) {
          log::warn!("Alternate-host navigation failed: {}", e);
        } else {
          committed = wait_for_commit();
        }
      }
      if !committed {
        if app_handle.get_webview_window("main").is_none() {
          log::info!("Main window closed before the backend document committed; stopping quietly.");
          kill_managed_child(&app_handle);
          return;
        }
        kill_managed_child(&app_handle);
        fail_startup(
          &app_handle,
          &format!(
            "Backend is ready on {} but the window never loaded the app (navigation to {} and {} did not commit). If a system proxy, VPN, or firewall is active, add localhost and 127.0.0.1 to its bypass/allow list and restart HermOS IDE.",
            final_server_url, primary_url, fallback_url
          ),
        );
      }
    }
  } else {
    // User closed the splash during boot — stop quietly. The RunEvent::Exit
    // handler reaps the sidecar via the pidfile; no dialog, no 8s hang.
    log::info!("Splash window closed during boot; stopping backend thread quietly.");
    kill_managed_child(&app_handle);
    return;
  }

  // Warmup AFTER first paint so provisioning (/api/auth/me -> SQLite
  // migrate on first boot) overlaps the IDE shell instead of blocking it.
  // Skip when the window is gone (closed during navigate).
  if app_handle.get_webview_window("main").is_none() {
    return;
  }
  server::warmup_server(&final_server_url);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  // Expose WebView2's CDP endpoint before any webview exists (Windows).
  browser_webview::init_cdp_env();
  let builder = tauri::Builder::default()
    .plugin(tauri_plugin_process::init())
    .plugin(tauri_plugin_dialog::init())
    .plugin(
      {
        #[cfg(debug_assertions)]
        let updater_builder = match std::env::var("HERMOS_TAURI_UPDATER_PUBKEY") {
          Ok(pubkey) if !pubkey.trim().is_empty() => {
            log::info!("Using HERMOS_TAURI_UPDATER_PUBKEY override for updater (debug)");
            tauri_plugin_updater::Builder::new().pubkey(pubkey)
          }
          _ => tauri_plugin_updater::Builder::new(),
        };
        #[cfg(not(debug_assertions))]
        let updater_builder = tauri_plugin_updater::Builder::new();
        updater_builder
      }
      .build(),
    )
    .plugin(
      tauri_plugin_log::Builder::default()
        .level(log::LevelFilter::Info)
        .build(),
    )
    .manage(NodeProcess(Mutex::new(None)))
    .manage(SplashBackendUrl(Mutex::new(None)))
    .manage(window::SplashNavState::new())
    .manage(InstanceToken(Mutex::new(None)))
    .invoke_handler(tauri::generate_handler![
      commands::pick_folder,
      commands::reveal_in_file_manager,
      commands::open_external_url,
      commands::is_msix_package,
      msstore::start_msstore_update,
      get_backend_url,
      get_instance_token,
      stop_node_sidecar,
      check_install_locks,
      browser_webview::browser_native_capabilities,
      browser_webview::browser_webview_create,
      browser_webview::browser_webview_set_bounds,
      browser_webview::browser_webview_navigate,
      browser_webview::browser_webview_focus,
      browser_webview::browser_webview_close
    ]);

  let app = builder
    .setup(move |app| {
      log::info!("HermOS IDE starting...");
      let app_handle = app.handle().clone();

      let nav_state = app_handle.state::<window::SplashNavState>();
      let has_left_splash = nav_state.flag();
      let backend_committed = nav_state.commit_flag();
      window::create_main_window(&app_handle, has_left_splash, backend_committed)?;

      // Boot sweep (sibling-vetoed, path-scoped): a crashed/killed prior
      // instance can orphan the Node sidecar and agent-browser daemons,
      // which then hold the backend port and dead CDP profile sockets.
      // Clearing them first prevents stale-backend reuse and daemon EOFs.
      #[cfg(target_os = "windows")]
      {
        let _ = kill_scoped_orphan_nodes(&app_handle);
      }

      let boot_handle = app_handle.clone();
      std::thread::spawn(move || {
        boot_backend_and_navigate(boot_handle);
      });

      let sweep_handle = app_handle.clone();
      std::thread::spawn(move || {
        sweep_legacy_installations(&sweep_handle);
      });

      // Store installs have no installer hooks, so the first launch creates
      // the Desktop shortcut itself (marker-guarded, MSIX only).
      let shortcut_handle = app_handle.clone();
      std::thread::spawn(move || {
        commands::ensure_store_desktop_shortcut(&shortcut_handle);
      });

      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building tauri application");

  app.run(|app_handle, event| {
    match event {
      RunEvent::ExitRequested { .. } | RunEvent::Exit => {
        log::info!("Terminating Node server on exit");
        kill_managed_child(app_handle);
      }
      _ => {}
    }
  });
}

#[cfg(test)]
mod startup_path_tests {
  use super::*;

  #[test]
  fn backend_webview_urls_prefer_localhost_on_macos_and_fallback_host() {
    let mac = backend_webview_urls(3001, "1.6.2", "macos");
    assert_eq!(mac[0], "http://localhost:3001/?v=1.6.2");
    assert_eq!(mac[1], "http://127.0.0.1:3001/?v=1.6.2");

    for target_os in ["windows", "linux"] {
      let other = backend_webview_urls(3001, "1.6.2", target_os);
      assert_eq!(other[0], "http://127.0.0.1:3001/?v=1.6.2");
      assert_eq!(other[1], "http://localhost:3001/?v=1.6.2");
    }

    for raw in mac {
      let url: tauri::Url = raw.parse().expect("valid backend url");
      assert!(window::is_backend_app_url(&url, Some(3001)));
      assert!(!window::is_backend_app_url(&url, Some(3002)));
    }
  }

  #[test]
  #[cfg(target_os = "windows")]
  fn verbatim_prefix_is_stripped_for_child_args() {
    let base = std::env::temp_dir().join("hermos").join("app dir").join("server.js");
    let verbatim = PathBuf::from(format!(r"\\?\{}", base.display()));
    // Verbatim prefix stripped; remainder (incl. spaces) byte-identical.
    assert_eq!(strip_verbatim_prefix(&verbatim), base);
    // UNC form folds to a plain UNC path.
    let unc_base = PathBuf::from(r"\\host\share\app dir\server.js");
    let unc_verbatim = PathBuf::from(r"\\?\UNC\host\share\app dir\server.js");
    assert_eq!(strip_verbatim_prefix(&unc_verbatim), unc_base);
    // Plain paths pass through untouched (including spaces).
    assert_eq!(strip_verbatim_prefix(&base), base);
    // No verbatim remnant may survive into a spawned Node arg.
    assert!(!strip_verbatim_prefix(&verbatim).to_string_lossy().starts_with(r"\\?\"));
  }

  #[test]
  #[cfg(not(target_os = "windows"))]
  fn verbatim_strip_is_identity_off_windows() {
    assert_eq!(
      strip_verbatim_prefix(Path::new("/opt/hermos/server.js")),
      PathBuf::from("/opt/hermos/server.js")
    );
  }

  #[test]
  #[cfg(target_os = "windows")]
  fn canonical_lower_agrees_across_case_and_short_aliases() {
    // Same directory spelled in different cases must normalize identically —
    // the own-exe exclusion and orphan-sweep scoping depend on it.
    let dir = std::env::temp_dir();
    let upper = dir.to_string_lossy().to_ascii_uppercase();
    assert_eq!(canonical_lower(&dir), canonical_lower(Path::new(&upper)));
    // Structural contract the callers rely on: either verbatim-canonical
    // (short aliases resolved) or the lowercase literal fallback (safe-side
    // miss) — never empty, never anything else.
    let norm = canonical_lower(&dir);
    let literal = dir.to_string_lossy().to_ascii_lowercase();
    assert!(!norm.is_empty());
    assert!(
      norm == literal || norm.starts_with(r"\\?\"),
      "canonical_lower must return verbatim-canonical or the literal: {norm}"
    );
  }

  #[test]
  #[cfg(target_os = "windows")]
  fn registered_install_dirs_never_panics_or_empties() {
    // Machine-dependent content (this box has a C:\Apps entry), so only
    // the structural contract is pinned: no panic, no empty entries.
    // A failure here would break multi-install sweep/probe coverage.
    for dir in registered_install_dirs() {
      assert!(!dir.as_os_str().is_empty());
    }
  }

  #[test]
  #[cfg(target_os = "windows")]
  fn legacy_dir_prefix_match_is_exact_and_case_insensitive() {
    let dir = std::env::temp_dir().join("hermos-sweep-test").join("HermOS IDE");
    std::fs::create_dir_all(&dir).expect("create legacy dir");
    let sibling = std::env::temp_dir().join("hermos-sweep-test").join("HermOS IDE2");
    std::fs::create_dir_all(&sibling).expect("create sibling dir");

    // Children must exist: canonical_lower resolves aliases only for existing
    // paths (nonexistent paths fall back to the literal — the documented
    // safe-side contract). Every production caller checks live exe paths.
    let inside = dir.join("app.exe");
    std::fs::write(&inside, b"exe").expect("create exe");
    let sibling_exe = sibling.join("app.exe");
    std::fs::write(&sibling_exe, b"exe").expect("create exe");

    assert!(path_is_under_legacy(&inside, &dir));
    // Sibling whose name extends the legacy dir name must NOT match — the
    // trailing-separator contract the uninstall guard depends on.
    assert!(!path_is_under_legacy(&sibling_exe, &dir));
    // Case-insensitive match through canonical_lower.
    let upper = std::env::temp_dir().join("hermos-sweep-test").join("HERMOS IDE").join("app.exe");
    assert!(path_is_under_legacy(&upper, &dir));

    std::fs::remove_dir_all(dir.parent().expect("parent")).expect("cleanup");
  }

  #[test]
  #[cfg(target_os = "windows")]
  fn extract_msi_guid_parses_only_valid_guids() {
    let guid = "12345678-1234-1234-1234-123456789ABC";
    assert_eq!(
      extract_msi_guid(&format!(r#"MsiExec.exe /I{{{guid}}}"#)),
      Some(guid.to_ascii_lowercase())
    );
    assert_eq!(
      extract_msi_guid(&format!(r#"MsiExec.exe /X{{{guid}}}"#)),
      Some(guid.to_ascii_lowercase())
    );
    // Wrong shape: too short, wrong charset, missing braces.
    assert_eq!(extract_msi_guid("MsiExec.exe /I{123}"), None);
    assert_eq!(extract_msi_guid(r#""C:\Apps\Uninstall.exe""#), None);
    assert_eq!(extract_msi_guid(""), None);
  }

  #[test]
  #[cfg(target_os = "windows")]
  fn wait_for_dir_removal_is_bounded_and_immediate_for_missing_dirs() {
    let dir = std::env::temp_dir().join("hermos-sweep-gone");
    std::fs::create_dir_all(&dir).expect("create dir");

    // Existing dir + tiny budget -> false, and the call returns (bounded).
    let started = std::time::Instant::now();
    assert!(!wait_for_dir_removal(&dir, std::time::Duration::from_millis(50)));
    assert!(started.elapsed() < std::time::Duration::from_secs(5));

    std::fs::remove_dir_all(&dir).expect("remove dir");
    // Missing dir -> immediate true, no sleeping.
    let started = std::time::Instant::now();
    assert!(wait_for_dir_removal(&dir, std::time::Duration::from_secs(10)));
    assert!(started.elapsed() < std::time::Duration::from_millis(500));
  }
}

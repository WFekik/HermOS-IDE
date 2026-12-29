use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

pub(crate) const PORT_RANGE_START: u16 = 3001;
pub(crate) const PORT_RANGE_END: u16 = 3999;

const SECRET_KEY_FILE: &str = ".secret_key";
/// Legacy Rust-side key filename. `.secret_key` is the single canonical file
/// shared with the Node sidecar (encryption.ts) and
/// scripts/rotate-encryption-key.mjs; `.enc_key` is only a migration source.
const LEGACY_ENC_KEY_FILE: &str = ".enc_key";

const SERVER_RELS: &[&str] = &[
  "_up_/.next-build/standalone/server.js",
  ".next-build/standalone/server.js",
  "_up_/.next/standalone/server.js",
  ".next/standalone/server.js",
  "standalone/server.js",
  "server.js",
];

/// Find an available TCP port on the loopback interface within the allowed range.
pub(crate) fn find_available_port(base_port: u16) -> Option<u16> {
  for port in base_port..=PORT_RANGE_END {
    if TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok() {
      return Some(port);
    }
  }
  None
}

/// Short deterministic scope id derived from this binary's install directory
/// so side-by-side editions (MSIX, NSIS, MSI) never share PID or port files.
pub(crate) fn install_scope_id_for_path(exe_dir: &Path) -> String {
  let normalized = std::fs::canonicalize(exe_dir)
    .unwrap_or_else(|_| exe_dir.to_path_buf())
    .to_string_lossy()
    .to_ascii_lowercase()
    .replace('/', "\\");
  // FNV-1a 64-bit: stable across runs and compilers with zero new dependencies.
  let mut hash: u64 = 0xcbf29ce484222325;
  for byte in normalized.as_bytes() {
    hash ^= *byte as u64;
    hash = hash.wrapping_mul(0x100000001b3);
  }
  format!("{hash:016x}")
}

pub(crate) fn install_scope_id() -> String {
  std::env::current_exe()
    .ok()
    .and_then(|exe| exe.parent().map(install_scope_id_for_path))
    .unwrap_or_else(|| "default".to_string())
}

fn port_cache_filename() -> String {
  format!("hermos-{}.port", install_scope_id())
}

/// Read the cached loopback port from disk if it lies inside the allowed range.
pub(crate) fn load_cached_port(app_data_dir: &Path) -> Option<u16> {
  let raw = std::fs::read_to_string(app_data_dir.join(port_cache_filename())).ok()?;
  let p: u16 = raw.trim().parse().ok()?;
  if (PORT_RANGE_START..=PORT_RANGE_END).contains(&p) {
    Some(p)
  } else {
    None
  }
}

/// Persist the active loopback port as an advisory hint for the next boot.
pub(crate) fn save_cached_port(app_data_dir: &Path, port: u16) {
  let _ = std::fs::write(app_data_dir.join(port_cache_filename()), port.to_string());
}

/// Choose the initial loopback port and whether it came from `HERMOS_DESKTOP_PORT`.
pub(crate) fn resolve_initial_port(app_data_dir: &Path) -> Option<(u16, bool)> {
  let env_raw = std::env::var("HERMOS_DESKTOP_PORT").ok();
  resolve_initial_port_with_env(app_data_dir, env_raw.as_deref())
}

fn resolve_initial_port_with_env(
  app_data_dir: &Path,
  env_port_raw: Option<&str>,
) -> Option<(u16, bool)> {
  let env_port = env_port_raw
    .and_then(|p| p.trim().parse::<u16>().ok())
    .filter(|p| (PORT_RANGE_START..=PORT_RANGE_END).contains(p));
  if let Some(port) = env_port {
    return Some((port, true));
  }

  let selected = load_cached_port(app_data_dir)
    .and_then(|cached| {
      if TcpListener::bind((Ipv4Addr::LOCALHOST, cached)).is_ok() {
        log::info!("Reusing cached port {}", cached);
        Some(cached)
      } else {
        log::info!("Cached port {} busy, scanning...", cached);
        None
      }
    })
    .or_else(|| find_available_port(PORT_RANGE_START))?;

  Some((selected, false))
}

/// Generate a 64-char lowercase hex secret from a real CSPRNG.
/// Fallible: callers route the error through `fail_startup` instead of panicking
/// under `panic = "abort"`.
pub(crate) fn generate_secure_secret() -> Result<String, String> {
  let mut bytes = [0u8; 32];
  getrandom::getrandom(&mut bytes)
    .map_err(|e| format!("CSPRNG failure: could not fill the encryption key buffer ({})", e))?;
  Ok(bytes.iter().map(|b| format!("{:02x}", b)).collect())
}

/// Generate a 32-char hex token for instance identity verification.
pub(crate) fn generate_instance_token() -> Result<String, String> {
  let mut bytes = [0u8; 16];
  getrandom::getrandom(&mut bytes)
    .map_err(|e| format!("CSPRNG failure: could not fill the instance token buffer ({})", e))?;
  Ok(bytes.iter().map(|b| format!("{:02x}", b)).collect())
}

pub(crate) fn is_valid_key(raw: &str) -> bool {
  raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Write a secret file with owner-only permissions where supported.
pub(crate) fn write_secret_file(path: &Path, contents: &str) -> std::io::Result<()> {
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
      .create(true)
      .truncate(true)
      .write(true)
      .mode(0o600)
      .open(path)?;
    f.write_all(contents.as_bytes())?;
    f.flush()
  }
  #[cfg(not(unix))]
  {
    std::fs::write(path, contents)
  }
}

fn read_validated_key_file(path: &Path) -> Result<String, String> {
  let raw = std::fs::read_to_string(path).map_err(|e| {
    format!(
      "Encryption key file {:?} exists but cannot be read: {}. Refusing to start with a fallback key — remove the file to regenerate.",
      path, e
    )
  })?;
  let key = raw.trim().to_string();
  if !is_valid_key(&key) {
    return Err(format!(
      "Encryption key file {:?} contains an invalid key (expected exactly 64 hex characters, got {}). Refusing to start with a fallback key — remove the file to regenerate.",
      path,
      key.len()
    ));
  }
  Ok(key)
}

/// Resolve (or create, then persist) the per-installation encryption key.
///
/// `.secret_key` is canonical: it is the file the Node sidecar and the key
/// rotation script read/write. `.enc_key` is a legacy name kept only as a
/// one-time migration source — preferring it (or mirroring it back over
/// `.secret_key`) would let a stale copy overwrite a rotated key and orphan
/// every stored secret.
pub(crate) fn resolve_encryption_key(app_data_dir: &Path) -> Result<String, String> {
  let secret_key_file = app_data_dir.join(SECRET_KEY_FILE);
  let legacy_key_file = app_data_dir.join(LEGACY_ENC_KEY_FILE);

  if secret_key_file.exists() {
    // Validate `.secret_key` first so a corrupt canonical file never destroys
    // a still-readable `.enc_key` recovery copy.
    let key = read_validated_key_file(&secret_key_file)?;
    if legacy_key_file.exists() {
      if let Err(e) = std::fs::remove_file(&legacy_key_file) {
        log::warn!("Failed to remove stale legacy key file {:?}: {}", legacy_key_file, e);
      }
    }
    return Ok(key);
  }

  if legacy_key_file.exists() {
    let key = read_validated_key_file(&legacy_key_file)?;
    write_secret_file(&secret_key_file, &key).map_err(|e| {
      format!(
        "Failed to migrate encryption key to {:?}: {}. Refusing to start without a persisted key.",
        secret_key_file, e
      )
    })?;
    log::info!("Migrated encryption key from {:?} to {:?}", legacy_key_file, secret_key_file);
    if let Err(e) = std::fs::remove_file(&legacy_key_file) {
      log::warn!("Failed to remove legacy key file {:?}: {}", legacy_key_file, e);
    }
    return Ok(key);
  }

  let new_key = generate_secure_secret()?;
  write_secret_file(&secret_key_file, &new_key).map_err(|e| {
    format!(
      "Failed to write encryption key to {:?}: {}. Refusing to start without a persisted key.",
      secret_key_file, e
    )
  })?;
  log::info!("Generated new encryption key at {:?}", secret_key_file);
  Ok(new_key)
}

/// Strip the Windows verbatim prefix (`\\?\`, incl. `\\?\UNC\` -> `\\`)
/// from a path before handing it to a child process as an argument.
#[cfg(target_os = "windows")]
pub(crate) fn strip_verbatim_prefix(p: &Path) -> PathBuf {
  const VERBATIM: &str = r"\\?\";
  const UNC: &str = r"\\?\UNC\";
  let s = p.to_string_lossy();
  if let Some(rest) = s.strip_prefix(UNC) {
    return PathBuf::from(format!(r"\\{rest}"));
  }
  if let Some(rest) = s.strip_prefix(VERBATIM) {
    return PathBuf::from(rest.to_string());
  }
  p.to_path_buf()
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn strip_verbatim_prefix(p: &Path) -> PathBuf {
  p.to_path_buf()
}

/// Locate the bundled Next.js standalone `server.js` entrypoint.
pub(crate) fn resolve_server_bundle_path(app_handle: &tauri::AppHandle) -> Option<PathBuf> {
  let mut search_bases: Vec<PathBuf> = Vec::new();
  if let Ok(d) = app_handle.path().resource_dir() {
    search_bases.push(d);
  }
  if let Ok(exe) = std::env::current_exe() {
    if let Some(parent) = exe.parent() {
      search_bases.push(parent.to_path_buf());
      search_bases.push(parent.join("resources"));
    }
  }
  search_bases
    .iter()
    .find_map(|base| {
      SERVER_RELS.iter().find_map(|rel| {
        let candidate = base.join(rel);
        candidate.exists().then_some(candidate)
      })
    })
    .map(|p| strip_verbatim_prefix(&p))
}

/// Hit initial auth routes after navigation so DB provisioning runs without blocking paint.
/// The instance token is required: every API route enforces it once
/// `HERMOS_INSTANCE_TOKEN` is set on the sidecar.
pub(crate) fn warmup_server(server_url: &str, instance_token: &str) {
  log::info!("Warming up server on {}...", server_url);
  let warmup = reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(10))
    .build()
    .unwrap_or_else(|_| reqwest::blocking::Client::new());
  for path in &["/api/auth/me", "/api/auth/status"] {
    let url = format!("{}{}", server_url, path);
    match warmup
      .get(&url)
      .header("X-HermOS-Instance-Token", instance_token)
      .send()
    {
      Ok(r) => log::info!("Warmup {} -> {}", path, r.status()),
      Err(e) => log::warn!("Warmup {} failed: {}", path, e),
    }
  }
  log::info!("Warmup done");
}

/// Verify that the listener on `addr` is our own Node sidecar by sending the
/// instance token to `/api/health` (which enforces it like every other route)
/// and checking for the non-secret sidecar marker header in the response.
///
/// Timeouts are tight on purpose: this runs in the startup hot path (polled
/// every 50ms), and the desktop `/api/health` intentionally skips the DB so
/// it answers in <50ms once Node is up.
pub(crate) fn server_reachable_with_token(addr: &str, expected_token: &str) -> bool {
  let socket_addr: SocketAddr = match addr.parse() {
    Ok(a) => a,
    Err(_) => return false,
  };
  let mut stream = match TcpStream::connect_timeout(&socket_addr, Duration::from_millis(200)) {
    Ok(s) => s,
    Err(_) => return false,
  };
  let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
  let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
  probe_health_stream(&mut stream, addr, expected_token)
}

fn probe_health_stream<S: Read + Write>(
  stream: &mut S,
  addr: &str,
  expected_token: &str,
) -> bool {
  let req = format!(
    "GET /api/health HTTP/1.1\r\nHost: {}\r\nX-HermOS-Instance-Token: {}\r\nConnection: close\r\n\r\n",
    addr, expected_token
  );
  if stream.write_all(req.as_bytes()).is_err() {
    return false;
  }
  let mut buf = Vec::new();
  let mut tmp = [0u8; 2048];
  loop {
    match stream.read(&mut tmp) {
      Ok(0) => break,
      Ok(n) => {
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() > 8192 {
          break;
        }
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
          break;
        }
      }
      Err(_) => break,
    }
  }
  health_response_is_hermos(&buf)
}

fn health_response_is_hermos(raw_response: &[u8]) -> bool {
  // Scan headers only: lowercasing the whole response would also process the
  // (untrusted) JSON body, and a marker match inside a body must never count
  // as authentication.
  let head_end = raw_response
    .windows(4)
    .position(|w| w == b"\r\n\r\n")
    .map(|i| i + 4)
    .unwrap_or(raw_response.len());
  let headers = String::from_utf8_lossy(&raw_response[..head_end]).to_ascii_lowercase();
  let status_ok = headers
    .lines()
    .next()
    .map(|line| line.contains(" 200 "))
    .unwrap_or(false);
  if !status_ok {
    return false;
  }
  headers.contains("x-hermos-instance: hermos")
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::io::Cursor;

  fn temp_test_dir(name: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .map(|d| d.as_nanos())
      .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
      "hermos-server-test-{}-{}-{}",
      name,
      std::process::id(),
      nanos
    ));
    let _ = std::fs::create_dir_all(&dir);
    dir
  }

  #[test]
  fn is_valid_key_requires_64_hex_chars() {
    let valid = "a1b2c3d4".repeat(8);
    assert!(is_valid_key(&valid));
    assert!(is_valid_key(&valid.to_ascii_uppercase()));
    assert!(!is_valid_key(&"a".repeat(63)));
    assert!(!is_valid_key(&"a".repeat(65)));
    assert!(!is_valid_key(&format!("{}z", &"a".repeat(63))));
  }

  #[test]
  fn generated_secrets_have_expected_hex_lengths() {
    let key = generate_secure_secret().expect("CSPRNG key");
    assert!(is_valid_key(&key));

    let token = generate_instance_token().expect("CSPRNG token");
    assert_eq!(token.len(), 32);
    assert!(token.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_ne!(key, generate_secure_secret().expect("second CSPRNG key"));
  }

  #[test]
  fn cached_port_roundtrip_respects_allowed_range() {
    let dir = temp_test_dir("port-cache");
    assert_eq!(load_cached_port(&dir), None);

    save_cached_port(&dir, PORT_RANGE_START + 42);
    assert_eq!(load_cached_port(&dir), Some(PORT_RANGE_START + 42));

    save_cached_port(&dir, 80);
    assert_eq!(load_cached_port(&dir), None);

    save_cached_port(&dir, PORT_RANGE_END + 1);
    assert_eq!(load_cached_port(&dir), None);

    let scope_a = install_scope_id_for_path(Path::new(r"C:\Program Files\HermOS IDE"));
    let scope_b = install_scope_id_for_path(Path::new(r"C:\Users\alice\AppData\Local\HermOS IDE"));
    assert_ne!(scope_a, scope_b);
    assert_eq!(scope_a.len(), 16);

    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn resolve_initial_port_prefers_valid_env_then_free_cached() {
    let dir = temp_test_dir("initial-port");
    let free = find_available_port(PORT_RANGE_START).expect("at least one free port");
    save_cached_port(&dir, free);

    // Out-of-range env override is ignored and falls back to free cached port.
    assert_eq!(
      resolve_initial_port_with_env(&dir, Some("80")),
      Some((free, false))
    );

    // Valid env override takes precedence and marks port_from_env = true.
    let override_port = PORT_RANGE_END - 1;
    assert_eq!(
      resolve_initial_port_with_env(&dir, Some(&override_port.to_string())),
      Some((override_port, true))
    );

    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn resolve_encryption_key_creates_and_validates_persisted_keys() {
    let dir = temp_test_dir("enc-key");
    let first = resolve_encryption_key(&dir).expect("create key");
    assert!(is_valid_key(&first));
    assert_eq!(
      std::fs::read_to_string(dir.join(SECRET_KEY_FILE)).expect("secret key file"),
      first
    );

    let second = resolve_encryption_key(&dir).expect("reload existing key");
    assert_eq!(second, first);

    std::fs::write(dir.join(SECRET_KEY_FILE), "not-valid-hex").expect("corrupt key");
    let err = resolve_encryption_key(&dir).expect_err("corrupt key must fail");
    assert!(err.contains("invalid key"));

    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn resolve_encryption_key_migrates_legacy_enc_key_once() {
    let dir = temp_test_dir("enc-key-legacy");
    let legacy = generate_secure_secret().expect("legacy key");
    write_secret_file(&dir.join(LEGACY_ENC_KEY_FILE), &legacy).expect("write legacy key");

    let resolved = resolve_encryption_key(&dir).expect("migrate legacy key");
    assert_eq!(resolved, legacy);
    assert_eq!(
      std::fs::read_to_string(dir.join(SECRET_KEY_FILE)).expect("migrated key file"),
      legacy
    );
    assert!(!dir.join(LEGACY_ENC_KEY_FILE).exists());

    // `.secret_key` is canonical: a divergent legacy file must never win,
    // and the stale duplicate is cleaned up.
    let rotated = generate_secure_secret().expect("rotated key");
    write_secret_file(&dir.join(LEGACY_ENC_KEY_FILE), &rotated).expect("write divergent legacy key");
    assert_eq!(resolve_encryption_key(&dir).expect("canonical key wins"), legacy);
    assert!(!dir.join(LEGACY_ENC_KEY_FILE).exists());

    let _ = std::fs::remove_dir_all(&dir);
  }

  struct MockStream<'a> {
    written: Vec<u8>,
    response: Cursor<&'a [u8]>,
  }

  impl Read for MockStream<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
      self.response.read(buf)
    }
  }

  impl Write for MockStream<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
      self.written.extend_from_slice(buf);
      Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
      Ok(())
    }
  }

  #[test]
  fn server_reachable_with_token_sends_token_and_checks_marker() {
    assert!(!server_reachable_with_token("not-an-addr", "tok-123"));

    let mut ok_stream = MockStream {
      written: Vec::new(),
      response: Cursor::new(
        b"HTTP/1.1 200 OK\r\nX-HermOS-Instance: hermos\r\nContent-Length: 2\r\n\r\nok",
      ),
    };
    assert!(probe_health_stream(&mut ok_stream, "127.0.0.1:3001", "tok-123"));
    let sent = String::from_utf8(ok_stream.written).expect("valid utf-8 HTTP request");
    assert!(sent.starts_with("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:3001\r\n"));
    assert!(sent.contains("X-HermOS-Instance-Token: tok-123\r\n"));

    let mut wrong_marker = MockStream {
      written: Vec::new(),
      response: Cursor::new(
        b"HTTP/1.1 200 OK\r\nX-HermOS-Instance: other\r\n\r\n",
      ),
    };
    assert!(!probe_health_stream(&mut wrong_marker, "127.0.0.1:3001", "tok-123"));

    let mut missing_marker = MockStream {
      written: Vec::new(),
      response: Cursor::new(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"),
    };
    assert!(!probe_health_stream(&mut missing_marker, "127.0.0.1:3001", "tok-123"));

    let mut non_200 = MockStream {
      written: Vec::new(),
      response: Cursor::new(
        b"HTTP/1.1 503 Service Unavailable\r\nX-HermOS-Instance: hermos\r\n\r\n",
      ),
    };
    assert!(!probe_health_stream(&mut non_200, "127.0.0.1:3001", "tok-123"));
  }
}

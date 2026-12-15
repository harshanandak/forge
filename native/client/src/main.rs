use hmac::{Hmac, Mac};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, UNIX_EPOCH};

const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
const UNIX_PATH_LIMIT: usize = 100;
const REPLY_DEADLINE: Duration = Duration::from_secs(30);

type HmacSha256 = Hmac<Sha256>;

enum DaemonOutcome {
    Done { exit_code: i32, stdout: String },
    Decline,
}

fn main() {
    std::process::exit(run());
}

fn run() -> i32 {
    let argv: Vec<String> = env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    if env::var("FORGE_DAEMON").ok().as_deref() == Some("1")
        && argv.first().map(String::as_str) != Some("--mcp")
        && argv.first().map(String::as_str) != Some("--hook")
        && let Some(DaemonOutcome::Done { exit_code, stdout }) = daemon_call(&argv)
    {
        let mut out = std::io::stdout().lock();
        if out.write_all(stdout.as_bytes()).is_err() || out.flush().is_err() {
            return 1;
        }
        return exit_code;
    }
    fallback(&argv)
}

fn fallback(argv: &[String]) -> i32 {
    let Some(package) = package_root() else {
        return 1;
    };
    let entry = package.join("dist").join("bin").join("forge.js");
    let status = Command::new("node")
        .arg(entry)
        .args(argv)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status();
    match status {
        Ok(value) => value.code().unwrap_or(1),
        Err(_) => 1,
    }
}

fn package_root() -> Option<PathBuf> {
    env::var_os("FORGE_NATIVE_PACKAGE").map(PathBuf::from)
}

fn daemon_call(argv: &[String]) -> Option<DaemonOutcome> {
    let package = package_root()?;
    let build = daemon_build(&package)?;
    let environment = environment_map();
    let device_root = daemon_device_root(&environment);
    let (address, key_path) = daemon_endpoint(&device_root, &build);
    if !address_usable(&address) {
        return None;
    }
    let key = read_daemon_key(Path::new(&device_root), Path::new(&key_path))?;
    let cwd = env::current_dir().ok()?.to_string_lossy().into_owned();
    let request = DaemonRequest {
        argv: argv.to_vec(),
        cwd,
        env: environment,
    };
    let (done, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = done.send(request_round_trip(&address, &key, &request));
    });
    match receiver.recv_timeout(REPLY_DEADLINE) {
        Ok(Some(outcome)) => Some(outcome),
        _ => None,
    }
}

struct DaemonRequest {
    argv: Vec<String>,
    cwd: String,
    env: BTreeMap<String, String>,
}

fn environment_map() -> BTreeMap<String, String> {
    let mut values = BTreeMap::new();
    for (name, value) in env::vars_os() {
        values.insert(
            name.to_string_lossy().into_owned(),
            value.to_string_lossy().into_owned(),
        );
    }
    values
}

fn daemon_device_root(environment: &BTreeMap<String, String>) -> String {
    let configured = environment.get("FORGE_DEVICE_ROOT").cloned();
    let path = configured.unwrap_or_else(|| {
        home_directory()
            .join(".forge")
            .to_string_lossy()
            .into_owned()
    });
    resolve_path(Path::new(&path))
        .to_string_lossy()
        .into_owned()
}

#[cfg(unix)]
fn home_directory() -> PathBuf {
    if let Some(home) = env::var_os("HOME") {
        return PathBuf::from(home);
    }
    unsafe {
        let user = libc::getpwuid(libc::geteuid());
        if !user.is_null() && !(*user).pw_dir.is_null() {
            let bytes = std::ffi::CStr::from_ptr((*user).pw_dir).to_bytes();
            return PathBuf::from(String::from_utf8_lossy(bytes).into_owned());
        }
    }
    PathBuf::from("/")
}

#[cfg(windows)]
fn home_directory() -> PathBuf {
    if let Some(home) = env::var_os("USERPROFILE") {
        return PathBuf::from(home);
    }
    use windows_sys::Win32::Security::TOKEN_QUERY;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    use windows_sys::Win32::UI::Shell::GetUserProfileDirectoryW;
    let mut token = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } != 0 {
        let mut size = 0u32;
        unsafe { GetUserProfileDirectoryW(token, std::ptr::null_mut(), &mut size) };
        if size > 0 {
            let mut buffer = vec![0u16; size as usize];
            if unsafe { GetUserProfileDirectoryW(token, buffer.as_mut_ptr(), &mut size) } != 0 {
                unsafe { windows_sys::Win32::Foundation::CloseHandle(token) };
                let end = buffer
                    .iter()
                    .position(|unit| *unit == 0)
                    .unwrap_or(buffer.len());
                return String::from_utf16_lossy(&buffer[..end]).into();
            }
        }
        unsafe { windows_sys::Win32::Foundation::CloseHandle(token) };
    }
    let drive = env::var_os("HOMEDRIVE").unwrap_or_default();
    let path = env::var_os("HOMEPATH").unwrap_or_default();
    let mut combined = drive;
    combined.push(path);
    combined.into()
}

fn resolve_path(path: &Path) -> PathBuf {
    let mut resolved = if path.is_absolute() {
        PathBuf::new()
    } else {
        env::current_dir().unwrap_or_else(|_| PathBuf::new())
    };
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => resolved.push(prefix.as_os_str()),
            Component::RootDir => resolved.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            Component::Normal(part) => resolved.push(part),
        }
    }
    resolved
}

fn daemon_build(package: &Path) -> Option<String> {
    let package_text = fs::read_to_string(package.join("package.json")).ok()?;
    let package_json: Value = serde_json::from_str(&package_text).ok()?;
    let version = package_json.get("version")?.as_str()?.to_owned();
    let mut commit: Option<String> = None;
    let mut dirty = false;
    if let Ok(text) = fs::read_to_string(package.join("dist").join("build.json"))
        && let Ok(value) = serde_json::from_str::<Value>(&text)
    {
        let recorded_version = value.get("version").and_then(Value::as_str);
        let recorded_commit = value.get("commit").and_then(Value::as_str);
        let recorded_dirty = value.get("dirty").and_then(Value::as_bool);
        if recorded_version == Some(version.as_str())
            && recorded_commit.is_some_and(valid_commit)
            && recorded_dirty.is_some()
        {
            commit = recorded_commit.map(str::to_owned);
            dirty = recorded_dirty.unwrap_or(false);
        }
    }
    let modified = build_modified(package);
    Some(format!(
        "{}\0{}\0{}\0{}",
        version,
        commit.unwrap_or_default(),
        dirty,
        modified
    ))
}

fn valid_commit(value: &str) -> bool {
    value == "unknown" || (value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn build_modified(package: &Path) -> String {
    let path = package.join("dist").join("src").join("version.js");
    let Ok(metadata) = fs::metadata(path) else {
        return "0".to_owned();
    };
    let Ok(modified) = metadata.modified() else {
        return "0".to_owned();
    };
    let duration = modified.duration_since(UNIX_EPOCH).unwrap_or_default();
    let milliseconds =
        duration.as_secs() as f64 * 1000.0 + f64::from(duration.subsec_nanos()) / 1_000_000.0;
    format!("{milliseconds}")
}

fn daemon_endpoint(device_root: &str, build: &str) -> (String, String) {
    let input = format!("{device_root}\0{build}");
    let digest = Sha256::digest(input.as_bytes());
    let id = digest[..12]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    #[cfg(windows)]
    {
        let root = Path::new(device_root);
        (
            format!("\\\\.\\pipe\\forge-daemon-{id}"),
            root.join(format!("daemon-{id}.key"))
                .to_string_lossy()
                .into_owned(),
        )
    }
    #[cfg(not(windows))]
    {
        (
            format!("{device_root}/daemon-{id}.sock"),
            format!("{device_root}/daemon-{id}.key"),
        )
    }
}

fn address_usable(address: &str) -> bool {
    cfg!(windows) || address.len() <= UNIX_PATH_LIMIT
}

fn proof(key: &[u8], role: &str, nonce: &str) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(role.as_bytes());
    mac.update(b"\0");
    mac.update(nonce.as_bytes());
    mac.finalize().into_bytes().into()
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 15)] as char);
    }
    out
}

fn proof_matches(key: &[u8], role: &str, nonce: &str, supplied: &str) -> bool {
    if supplied.len() != 64
        || !supplied
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return false;
    }
    let mut decoded = [0u8; 32];
    for (index, target) in decoded.iter_mut().enumerate() {
        let high = u8::from_str_radix(&supplied[index * 2..index * 2 + 1], 16).unwrap_or(0);
        let low = u8::from_str_radix(&supplied[index * 2 + 1..index * 2 + 2], 16).unwrap_or(0);
        *target = (high << 4) | low;
    }
    let expected = proof(key, role, nonce);
    let mut difference = 0u8;
    for index in 0..32 {
        difference |= decoded[index] ^ expected[index];
    }
    difference == 0
}

fn encode_frame(value: &Value) -> Option<Vec<u8>> {
    let body = serde_json::to_vec(value).ok()?;
    if body.len() > MAX_FRAME_BYTES {
        return None;
    }
    let mut frame = Vec::with_capacity(4 + body.len());
    frame.extend_from_slice(&(body.len() as u32).to_le_bytes());
    frame.extend_from_slice(&body);
    Some(frame)
}

fn read_frame(stream: &mut impl Read) -> Option<Value> {
    let mut header = [0u8; 4];
    stream.read_exact(&mut header).ok()?;
    let length = u32::from_le_bytes(header) as usize;
    if length > MAX_FRAME_BYTES {
        return None;
    }
    let mut body = vec![0u8; length];
    stream.read_exact(&mut body).ok()?;
    serde_json::from_slice(&body).ok()
}

#[cfg(unix)]
fn connect_stream(address: &str) -> Option<impl Read + Write> {
    std::os::unix::net::UnixStream::connect(address).ok()
}

#[cfg(windows)]
fn connect_stream(address: &str) -> Option<impl Read + Write> {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(address)
        .ok()
}

fn request_round_trip(address: &str, key: &[u8], request: &DaemonRequest) -> Option<DaemonOutcome> {
    let mut nonce_bytes = [0u8; 16];
    getrandom::fill(&mut nonce_bytes).ok()?;
    let client_nonce = hex_lower(&nonce_bytes);
    let mut stream = connect_stream(address)?;
    let hello = json!({"v": 1, "kind": "hello", "nonce": client_nonce});
    stream.write_all(&encode_frame(&hello)?).ok()?;
    let challenge = read_frame(&mut stream)?;
    if challenge.get("v") != Some(&json!(1)) || challenge.get("kind") != Some(&json!("challenge")) {
        return None;
    }
    let server_nonce = challenge.get("nonce")?.as_str()?;
    let server_proof = challenge.get("proof")?.as_str()?;
    if !proof_matches(key, "server", &client_nonce, server_proof) {
        return None;
    }
    let client_proof = hex_lower(&proof(key, "client", server_nonce));
    let mut env = Map::new();
    for (name, value) in &request.env {
        env.insert(name.clone(), Value::String(value.clone()));
    }
    let body = json!({
        "v": 1,
        "kind": "cli",
        "argv": request.argv,
        "cwd": request.cwd,
        "env": env,
        "proof": client_proof,
    });
    stream.write_all(&encode_frame(&body)?).ok()?;
    let reply = read_frame(&mut stream)?;
    if reply.get("v") != Some(&json!(1)) {
        return None;
    }
    match reply.get("kind")?.as_str()? {
        "done" => {
            let exit_code = reply.get("exitCode")?.as_f64()?;
            if exit_code.fract() != 0.0
                || exit_code < f64::from(i32::MIN)
                || exit_code > f64::from(i32::MAX)
            {
                return None;
            }
            Some(DaemonOutcome::Done {
                exit_code: exit_code as i32,
                stdout: reply.get("stdout")?.as_str()?.to_owned(),
            })
        }
        "decline" if reply.get("reason").is_some_and(Value::is_string) => {
            Some(DaemonOutcome::Decline)
        }
        _ => None,
    }
}

#[cfg(unix)]
fn read_daemon_key(device_root: &Path, key_path: &Path) -> Option<Vec<u8>> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let uid = unsafe { libc::geteuid() };
    let parent = fs::symlink_metadata(device_root).ok()?;
    if !parent.file_type().is_dir() || parent.uid() != uid || parent.mode() & 0o7777 != 0o700 {
        return None;
    }
    let mut options = fs::OpenOptions::new();
    options
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = options.open(key_path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.file_type().is_file()
        || metadata.nlink() != 1
        || metadata.len() > 64
        || metadata.uid() != uid
        || metadata.mode() & 0o7777 != 0o600
    {
        return None;
    }
    let mut text = String::new();
    file.take(metadata.len()).read_to_string(&mut text).ok()?;
    if text.len() != 64
        || !text
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return None;
    }
    let mut key = Vec::with_capacity(32);
    for index in 0..32 {
        key.push(u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).ok()?);
    }
    Some(key)
}

#[cfg(windows)]
fn read_daemon_key(device_root: &Path, key_path: &Path) -> Option<Vec<u8>> {
    windows_key::read_daemon_key(device_root, key_path)
}

#[cfg(windows)]
mod windows_key;

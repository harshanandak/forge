#[cfg(windows)]
use crate::windows_key::read_key;
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::{
    collections::BTreeMap, env, ffi::OsString, path::Path, sync::mpsc, thread, time::Duration,
};
#[cfg(windows)]
use windows_sys::Win32::Security::Cryptography as crypto;
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::SECURITY_IDENTIFICATION;
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
#[cfg(unix)]
const UNIX_PATH_LIMIT: usize = 100;
const REPLY_DEADLINE: Duration = Duration::from_secs(30);
type HmacSha256 = Hmac<Sha256>;
type Prepared = (String, Vec<u8>, Request);
pub enum Reply {
    Done(Done),
    Decline,
}
pub struct Done {
    pub exit_code: i32,
    pub stdout: String,
}
struct Request {
    argv: Vec<String>,
    cwd: String,
    env: BTreeMap<String, String>,
}
pub fn call(package: &Path, arguments: &[OsString]) -> Option<Reply> {
    exchange_with_deadline(prepare(package, arguments)?, REPLY_DEADLINE)
}
fn prepare(package: &Path, arguments: &[OsString]) -> Option<Prepared> {
    let argv = arguments
        .iter()
        .map(|argument| argument.as_os_str().to_str().map(str::to_owned))
        .collect::<Option<Vec<_>>>()?;
    let mut environment = BTreeMap::new();
    for (name, value) in env::vars_os() {
        let name = name.to_str()?.to_owned();
        #[cfg(windows)]
        if name.starts_with('=') {
            continue;
        }
        environment.insert(name, value.to_str()?.to_owned());
    }
    let cwd = env::current_dir().ok()?.as_os_str().to_str()?.to_owned();
    let root = device_root(&environment, &cwd)?;
    let build = build_identity(package)?;
    let (address, key_path) = endpoint(&root, &build);
    #[cfg(unix)]
    (address.len() <= UNIX_PATH_LIMIT).then_some(())?;
    let key = read_key(Path::new(&root), Path::new(&key_path))?;
    let request = Request {
        argv,
        cwd,
        env: environment,
    };
    Some((address, key, request))
}
fn nonempty_device_root(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}
#[cfg(unix)]
fn device_root(environment: &BTreeMap<String, String>, cwd: &str) -> Option<String> {
    let input =
        nonempty_device_root(environment.get("FORGE_DEVICE_ROOT").cloned()).or_else(|| {
            let home = environment.get("HOME")?;
            Some(format!(
                "{}/.forge",
                if home.is_empty() { "." } else { home }
            ))
        })?;
    Some(resolve_path(&input, cwd))
}
#[cfg(unix)]
fn resolve_path(path: &str, cwd: &str) -> String {
    let mut parts = Vec::new();
    for part in [cwd, path]
        .into_iter()
        .skip(usize::from(path.starts_with('/')))
        .flat_map(|text| text.split('/'))
    {
        if part == ".." {
            parts.pop();
        } else if !part.is_empty() && part != "." {
            parts.push(part);
        }
    }
    format!("/{}", parts.join("/"))
}
#[cfg(windows)]
fn device_root(_environment: &BTreeMap<String, String>, _cwd: &str) -> Option<String> {
    let path = nonempty_device_root(env::var("FORGE_DEVICE_ROOT").ok()).or_else(|| {
        env::var("USERPROFILE")
            .ok()
            .map(|home| format!("{home}\\.forge"))
    })?;
    let bytes = path.as_bytes();
    let plain = bytes.len() > 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\'
        && !path.ends_with('\\')
        && !path.contains('/')
        && path[3..]
            .split('\\')
            .all(|part| !part.is_empty() && part != "." && part != "..");
    plain.then_some(path)
}
fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}
fn package_version(package: &Path) -> Option<String> {
    let value = read_json(&package.join("package.json"))?;
    (value.get("name")?.as_str()? == "@southbrick/forge").then_some(())?;
    Some(value.get("version")?.as_str()?.to_owned())
}
fn lower_hex(text: &str, len: usize) -> bool {
    text.len() == len
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}
fn recorded_build(package: &Path) -> Option<(String, String, bool)> {
    let value = read_json(&package.join("dist").join("build.json"))?;
    let version = value.get("version")?.as_str()?;
    let commit = value.get("commit")?.as_str()?;
    let dirty = value.get("dirty")?.as_bool()?;
    (commit == "unknown" || lower_hex(commit, 40))
        .then(|| (version.to_owned(), commit.to_owned(), dirty))
}
#[cfg(unix)]
fn build_modified(package: &Path) -> String {
    let Ok(metadata) = fs::metadata(package.join("dist/src/version.js")) else {
        return "0".to_owned();
    };
    (i128::from(metadata.mtime()) * 1_000_000_000 + i128::from(metadata.mtime_nsec())).to_string()
}
#[cfg(windows)]
fn build_modified(package: &Path) -> String {
    use std::os::windows::fs::MetadataExt;
    let Ok(metadata) = fs::metadata(package.join("dist/src/version.js")) else {
        return "0".to_owned();
    };
    (i128::from(metadata.last_write_time()) * 100 - 11_644_473_600_000_000_000).to_string()
}
fn build_identity(package: &Path) -> Option<String> {
    let (version, commit, dirty) =
        recorded_build(package).unwrap_or((package_version(package)?, String::new(), false));
    Some(format!(
        "{version}\0{commit}\0{dirty}\0{}",
        build_modified(package)
    ))
}
fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn endpoint(root: &str, build: &str) -> (String, String) {
    let digest = Sha256::digest(format!("{root}\0{build}").as_bytes());
    let id = hex_lower(&digest[..12]);
    if cfg!(windows) {
        return (
            format!("\\\\.\\pipe\\forge-daemon-{id}"),
            format!("{root}\\daemon-{id}.key"),
        );
    }
    let base = format!("{}/daemon-{id}", root.trim_end_matches('/'));
    (format!("{base}.sock"), format!("{base}.key"))
}
#[cfg(unix)]
fn read_key(root: &Path, path: &Path) -> Option<Vec<u8>> {
    let uid = unsafe { libc::geteuid() };
    let parent = fs::symlink_metadata(root).ok()?;
    (parent.file_type().is_dir() && parent.uid() == uid && parent.mode() & 0o7777 == 0o700)
        .then_some(())?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let metadata = file.metadata().ok()?;
    (metadata.file_type().is_file()
        && metadata.nlink() == 1
        && metadata.len() <= 64
        && metadata.uid() == uid
        && metadata.mode() & 0o7777 == 0o600)
        .then_some(())?;
    let mut text = String::new();
    file.take(metadata.len()).read_to_string(&mut text).ok()?;
    decode_key(&text)
}
pub(crate) fn decode_key(text: &str) -> Option<Vec<u8>> {
    lower_hex(text, 64).then_some(())?;
    (0..32)
        .map(|index| u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).ok())
        .collect()
}
fn proof(key: &[u8], role: &str, nonce: &str) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(format!("{role}\0{nonce}").as_bytes());
    mac.finalize().into_bytes().into()
}
fn proof_matches(key: &[u8], role: &str, nonce: &str, supplied: &str) -> bool {
    let Some(decoded) = decode_key(supplied) else {
        return false;
    };
    let expected = proof(key, role, nonce);
    decoded
        .iter()
        .zip(expected)
        .fold(0u8, |difference, (left, right)| difference | (left ^ right))
        == 0
}
#[cfg(unix)]
fn random_nonce() -> Option<String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom")
        .ok()?
        .read_exact(&mut bytes)
        .ok()?;
    Some(hex_lower(&bytes))
}
#[cfg(windows)]
fn random_nonce() -> Option<String> {
    let mut bytes = [0u8; 16];
    let status = unsafe {
        crypto::BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            crypto::BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    (status == 0).then(|| hex_lower(&bytes))
}
fn write_frame(stream: &mut impl Write, value: &Value) -> Option<()> {
    let body = serde_json::to_vec(value).ok()?;
    (body.len() <= MAX_FRAME_BYTES).then_some(())?;
    let mut frame = (body.len() as u32).to_le_bytes().to_vec();
    frame.extend_from_slice(&body);
    stream.write_all(&frame).ok()
}
fn read_frame(stream: &mut impl Read) -> Option<Value> {
    let mut header = [0u8; 4];
    stream.read_exact(&mut header).ok()?;
    let length = u32::from_le_bytes(header) as usize;
    (length <= MAX_FRAME_BYTES).then_some(())?;
    let mut body = vec![0u8; length];
    stream.read_exact(&mut body).ok()?;
    serde_json::from_slice(&body).ok()
}
fn valid_message(value: &Value, kind: &str) -> bool {
    value.get("v").and_then(Value::as_u64) == Some(1)
        && value.get("kind").and_then(Value::as_str) == Some(kind)
}
#[cfg(unix)]
fn connect(address: &str) -> Option<UnixStream> {
    UnixStream::connect(address).ok()
}
#[cfg(windows)]
fn connect(address: &str) -> Option<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .security_qos_flags(SECURITY_IDENTIFICATION)
        .open(address)
        .ok()
}
fn round_trip(address: &str, key: &[u8], request: Request) -> Option<Reply> {
    let client_nonce = random_nonce()?;
    let mut stream = connect(address)?;
    write_frame(
        &mut stream,
        &json!({"v": 1, "kind": "hello", "nonce": client_nonce}),
    )?;
    let challenge = read_frame(&mut stream)?;
    valid_message(&challenge, "challenge").then_some(())?;
    let server_nonce = challenge.get("nonce")?.as_str()?;
    let server_proof = challenge.get("proof")?.as_str()?;
    proof_matches(key, "server", &client_nonce, server_proof).then_some(())?;
    let client_proof = hex_lower(&proof(key, "client", server_nonce));
    write_frame(
        &mut stream,
        &json!({
            "v": 1,
            "kind": "cli",
            "argv": request.argv,
            "cwd": request.cwd,
            "env": request.env,
            "proof": client_proof,
        }),
    )?;
    let reply = read_frame(&mut stream)?;
    if valid_message(&reply, "decline") && reply.get("reason")?.is_string() {
        return Some(Reply::Decline);
    }
    valid_message(&reply, "done").then_some(())?;
    let code = reply.get("exitCode")?.as_f64()?;
    (code.fract() == 0.0).then_some(())?;
    Some(Reply::Done(Done {
        exit_code: (code % 4_294_967_296.0).rem_euclid(4_294_967_296.0) as u32 as i32,
        stdout: reply.get("stdout")?.as_str()?.to_owned(),
    }))
}
fn exchange_with_deadline(prepared: Prepared, deadline: Duration) -> Option<Reply> {
    let (address, key, request) = prepared;
    let (done, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = done.send(round_trip(&address, &key, request));
    });
    receiver.recv_timeout(deadline).ok().flatten()
}
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;
    use std::time::Instant;
    #[test]
    fn the_exchange_deadline_expires_without_waiting_for_a_silent_peer() {
        let path = env::temp_dir().join(format!(
            "forge-native-deadline-{}-{}",
            std::process::id(),
            1
        ));
        let listener = UnixListener::bind(&path).unwrap();
        thread::spawn(move || {
            let _accepted = listener.accept();
            thread::sleep(Duration::from_secs(1));
        });
        let started = Instant::now();
        let outcome = exchange_with_deadline(
            (
                path.to_str().unwrap().to_owned(),
                vec![0; 32],
                Request {
                    argv: Vec::new(),
                    cwd: "/".to_owned(),
                    env: BTreeMap::new(),
                },
            ),
            Duration::from_millis(20),
        );
        assert!(outcome.is_none());
        assert!(started.elapsed() < Duration::from_millis(750));
        let _ = fs::remove_file(path);
    }
}

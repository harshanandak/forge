#![cfg(unix)]

use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, UNIX_EPOCH};

static NEXT_DIRECTORY: AtomicUsize = AtomicUsize::new(0);

const NODE_SCRIPT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/fake-node-arguments"
);
const KEY: [u8; 32] = [7; 32];
const DONE_TEXT: &str = "done héllo  💥\n";

type HmacSha256 = Hmac<Sha256>;

struct TempDirectory(PathBuf);

impl TempDirectory {
    fn new() -> Self {
        let path = Path::new("/tmp").join(format!(
            "fd{}-{}",
            std::process::id(),
            NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_package(package: &Path) {
    fs::create_dir_all(package.join("dist/bin")).unwrap();
    fs::create_dir_all(package.join("dist/src")).unwrap();
    fs::write(
        package.join("package.json"),
        r#"{"name":"@southbrick/forge","version":"0.0.0"}"#,
    )
    .unwrap();
    fs::write(package.join("dist/bin/forge.js"), "").unwrap();
    fs::write(package.join("dist/src/version.js"), "").unwrap();
}

fn copy_executable(source: impl AsRef<Path>, target: &Path) {
    if fs::hard_link(&source, target).is_err() {
        let copy = Command::new("cp").arg(source.as_ref()).arg(target).status();
        assert!(copy.unwrap().success());
    }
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

fn build_modified(package: &Path) -> String {
    let metadata = fs::metadata(package.join("dist/src/version.js")).unwrap();
    let duration = metadata
        .modified()
        .unwrap()
        .duration_since(UNIX_EPOCH)
        .unwrap();
    duration.as_nanos().to_string()
}

fn endpoint(device: &Path, package: &Path) -> (String, String) {
    let root = device.to_str().unwrap();
    let build = format!("0.0.0\0\0false\0{}", build_modified(package));
    let digest = Sha256::digest(format!("{root}\0{build}").as_bytes());
    let id = hex_lower(&digest[..12]);
    (
        format!("{root}/daemon-{id}.sock"),
        format!("{root}/daemon-{id}.key"),
    )
}

fn proof(key: &[u8], role: &str, nonce: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(key).unwrap();
    mac.update(role.as_bytes());
    mac.update(b"\0");
    mac.update(nonce.as_bytes());
    hex_lower(&mac.finalize().into_bytes())
}

struct Fixture {
    temp: TempDirectory,
    package: PathBuf,
    program: PathBuf,
    node_directory: PathBuf,
    arguments_file: PathBuf,
    device: PathBuf,
    home: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = TempDirectory::new();
        let package = temp.path().join("package");
        write_package(&package);
        let program_directory = package.join("program");
        fs::create_dir(&program_directory).unwrap();
        let program = program_directory.join("forge-native");
        copy_executable(env!("CARGO_BIN_EXE_forge-native"), &program);
        let node_directory = temp.path().join("n");
        fs::create_dir(&node_directory).unwrap();
        let node = node_directory.join("node");
        symlink(NODE_SCRIPT, &node).unwrap();
        let device = temp.path().join("d");
        fs::create_dir(&device).unwrap();
        fs::set_permissions(&device, fs::Permissions::from_mode(0o700)).unwrap();
        let home = temp.path().join("h");
        fs::create_dir(&home).unwrap();
        let arguments_file = temp.path().join("arguments");
        Self {
            temp,
            package,
            program,
            node_directory,
            arguments_file,
            device,
            home,
        }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command
            .env_clear()
            .env("PATH", &self.node_directory)
            .env("HOME", &self.home)
            .env("FORGE_DEVICE_ROOT", &self.device)
            .env("FORGE_FAKE_NODE_ARGS", &self.arguments_file);
        command
    }

    fn run(&self, arguments: &[&str]) -> Output {
        self.command().args(arguments).output().unwrap()
    }

    fn endpoint(&self) -> (String, String) {
        endpoint(&self.device, &self.package)
    }

    fn publish_key(&self) {
        let (_, key_path) = self.endpoint();
        fs::write(&key_path, hex_lower(&KEY)).unwrap();
        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600)).unwrap();
    }

    fn user_arguments(&self) -> Vec<Vec<u8>> {
        let bytes = fs::read(&self.arguments_file).unwrap();
        let mut parts = bytes
            .split(|byte| *byte == 0)
            .map(<[u8]>::to_vec)
            .collect::<Vec<_>>();
        assert_eq!(parts.pop(), Some(Vec::new()));
        assert!(parts[0].ends_with(b"dist/bin/forge.js"));
        parts.split_off(1)
    }
}

fn bytes(arguments: &[&str]) -> Vec<Vec<u8>> {
    arguments
        .iter()
        .map(|argument| argument.as_bytes().to_vec())
        .collect()
}

fn stderr(output: &Output) -> String {
    String::from_utf8(output.stderr.clone()).unwrap()
}

fn assert_fallback(fixture: &Fixture, output: &Output, arguments: &[&str]) {
    assert!(output.status.success(), "{}", stderr(output));
    assert_eq!(fixture.user_arguments(), bytes(arguments));
}

fn write_frame(stream: &mut UnixStream, value: &Value) {
    let body = serde_json::to_vec(value).unwrap();
    stream
        .write_all(&(body.len() as u32).to_le_bytes())
        .unwrap();
    stream.write_all(&body).unwrap();
}

fn read_frame(stream: &mut UnixStream) -> Option<Value> {
    let mut header = [0u8; 4];
    stream.read_exact(&mut header).ok()?;
    let length = u32::from_le_bytes(header) as usize;
    if length > 64 * 1024 * 1024 {
        return None;
    }
    let mut body = vec![0u8; length];
    stream.read_exact(&mut body).ok()?;
    serde_json::from_slice(&body).ok()
}

enum Behavior {
    Done,
    Decline,
    Close,
    Oversized,
    InvalidJson,
    WrongProof,
    UppercaseProof,
    NonInteger,
}

struct FakeDaemon {
    frames: Arc<Mutex<Vec<Value>>>,
    thread: JoinHandle<()>,
}

impl FakeDaemon {
    fn join(self) -> Vec<String> {
        let frames = Arc::clone(&self.frames);
        self.thread.join().unwrap();
        frames
            .lock()
            .unwrap()
            .iter()
            .filter_map(|frame| frame.get("kind")?.as_str().map(str::to_owned))
            .collect()
    }
}

fn serve(address: &str, behavior: Behavior) -> FakeDaemon {
    let listener = UnixListener::bind(address).unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let server_frames = Arc::clone(&frames);
    let thread = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        match behavior {
            Behavior::Close => return,
            Behavior::Oversized => {
                stream
                    .write_all(&(64 * 1024 * 1024u32 + 1).to_le_bytes())
                    .unwrap();
                let _ = stream.read_to_end(&mut Vec::new());
                return;
            }
            Behavior::InvalidJson => {
                let body = b"not-json";
                stream
                    .write_all(&(body.len() as u32).to_le_bytes())
                    .unwrap();
                stream.write_all(body).unwrap();
                return;
            }
            _ => {}
        }
        let Some(hello) = read_frame(&mut stream) else {
            return;
        };
        server_frames.lock().unwrap().push(hello.clone());
        let client_nonce = hello.get("nonce").unwrap().as_str().unwrap();
        let server_nonce = "server-nonce";
        let correct = proof(&KEY, "server", client_nonce);
        let server_proof = match behavior {
            Behavior::WrongProof => proof(&[9; 32], "server", client_nonce),
            Behavior::UppercaseProof => correct.to_uppercase(),
            _ => correct,
        };
        write_frame(
            &mut stream,
            &json!({
                "v": 1,
                "kind": "challenge",
                "nonce": server_nonce,
                "proof": server_proof,
            }),
        );
        let Some(request) = read_frame(&mut stream) else {
            return;
        };
        server_frames.lock().unwrap().push(request);
        let reply = match behavior {
            Behavior::Done => json!({
                "v": 1,
                "kind": "done",
                "exitCode": 73,
                "stdout": DONE_TEXT,
            }),
            Behavior::Decline => json!({
                "v": 1,
                "kind": "decline",
                "reason": "write",
            }),
            Behavior::NonInteger => json!({
                "v": 1,
                "kind": "done",
                "exitCode": 1.5,
                "stdout": "unreached",
            }),
            _ => return,
        };
        write_frame(&mut stream, &reply);
    });
    FakeDaemon { frames, thread }
}

fn served_fixture(behavior: Behavior) -> (Fixture, FakeDaemon) {
    let fixture = Fixture::new();
    fixture.publish_key();
    let (address, _) = fixture.endpoint();
    let daemon = serve(&address, behavior);
    (fixture, daemon)
}

#[test]
fn done_writes_non_ascii_output_exits_nonzero_and_never_runs_node() {
    let (fixture, daemon) = served_fixture(Behavior::Done);
    let output = fixture.run(&["issue", "show", "id"]);
    assert_eq!(output.status.code(), Some(73));
    assert_eq!(output.stdout, DONE_TEXT.as_bytes());
    assert!(!fixture.arguments_file.exists());
    assert_eq!(daemon.join(), vec!["hello", "cli"]);
}

#[test]
fn a_build_time_that_rounds_differently_in_rust_and_node_still_finds_the_daemon() {
    let fixture = Fixture::new();
    fs::File::options()
        .write(true)
        .open(fixture.package.join("dist/src/version.js"))
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::new(1_797_338_096, 245_781_200))
        .unwrap();
    assert_eq!(build_modified(&fixture.package), "1797338096245781200");
    fixture.publish_key();
    let daemon = serve(&fixture.endpoint().0, Behavior::Done);
    let output = fixture.run(&["issue", "list"]);
    assert_eq!(output.status.code(), Some(73));
    assert_eq!(daemon.join(), vec!["hello", "cli"]);
}

#[test]
fn decline_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::Decline);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(
        fs::read(fixture.arguments_file.with_extension("mode")).unwrap(),
        b"0"
    );
    assert_eq!(daemon.join(), vec!["hello", "cli"]);
}

#[test]
fn no_socket_falls_back_with_the_original_arguments() {
    let fixture = Fixture::new();
    fixture.publish_key();
    let output = fixture.run(&["issue", "list"]);
    assert!(
        fs::read(fixture.arguments_file.with_extension("mode"))
            .unwrap()
            .is_empty()
    );
    assert_fallback(&fixture, &output, &["issue", "list"]);
}

#[test]
fn no_key_falls_back_with_the_original_arguments() {
    let fixture = Fixture::new();
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
}

#[test]
fn a_connection_closed_early_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::Close);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.join(), Vec::<String>::new());
}

#[test]
fn an_oversized_frame_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::Oversized);
    let started = Instant::now();
    let output = fixture.run(&["issue", "list"]);
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.join(), Vec::<String>::new());
}

#[test]
fn invalid_json_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::InvalidJson);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.join(), Vec::<String>::new());
}

#[test]
fn a_wrong_proof_falls_back_and_never_sends_a_second_frame() {
    let (fixture, daemon) = served_fixture(Behavior::WrongProof);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.join(), vec!["hello"]);
}

#[test]
fn an_uppercase_proof_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::UppercaseProof);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.join(), vec!["hello"]);
}

#[test]
fn a_non_integer_exit_code_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::NonInteger);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.join(), vec!["hello", "cli"]);
}

fn key_failure(mutate: impl FnOnce(&Fixture)) {
    let fixture = Fixture::new();
    mutate(&fixture);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
}

#[test]
fn key_mode_0644_falls_back_with_the_original_arguments() {
    key_failure(|fixture| {
        fixture.publish_key();
        let (_, key_path) = fixture.endpoint();
        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o644)).unwrap();
    });
}

#[test]
fn folder_mode_0755_falls_back_with_the_original_arguments() {
    key_failure(|fixture| {
        fixture.publish_key();
        fs::set_permissions(&fixture.device, fs::Permissions::from_mode(0o755)).unwrap();
    });
}

#[test]
fn a_symlinked_key_falls_back_with_the_original_arguments() {
    key_failure(|fixture| {
        let real = fixture.temp.path().join("real-key");
        fs::write(&real, hex_lower(&KEY)).unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
        let (_, key_path) = fixture.endpoint();
        symlink(&real, &key_path).unwrap();
    });
}

#[test]
fn a_key_with_two_links_falls_back_with_the_original_arguments() {
    key_failure(|fixture| {
        fixture.publish_key();
        let (_, key_path) = fixture.endpoint();
        fs::hard_link(&key_path, fixture.temp.path().join("second-key")).unwrap();
    });
}

#[test]
fn a_key_over_64_bytes_falls_back_with_the_original_arguments() {
    key_failure(|fixture| {
        let (_, key_path) = fixture.endpoint();
        fs::write(&key_path, "a".repeat(65)).unwrap();
        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600)).unwrap();
    });
}

#[test]
fn a_non_hex_key_falls_back_with_the_original_arguments() {
    key_failure(|fixture| {
        let (_, key_path) = fixture.endpoint();
        fs::write(&key_path, format!("{}g", "a".repeat(63))).unwrap();
        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600)).unwrap();
    });
}

#[test]
fn a_non_utf8_argument_falls_back_with_the_original_argument() {
    let fixture = Fixture::new();
    fixture.publish_key();
    let argument = OsString::from_vec(vec![b'b', b'a', b'd', 0xff]);
    let output = fixture.command().arg(&argument).output().unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(fixture.user_arguments(), vec![vec![b'b', b'a', b'd', 0xff]]);
}

#[test]
fn a_non_utf8_environment_value_falls_back_with_the_original_arguments() {
    let fixture = Fixture::new();
    fixture.publish_key();
    let output = fixture
        .command()
        .env(
            OsStr::from_bytes(b"BAD_VALUE"),
            OsStr::from_bytes(b"bad\xff"),
        )
        .args(["issue", "list"])
        .output()
        .unwrap();
    assert_fallback(&fixture, &output, &["issue", "list"]);
}

#[test]
fn a_non_utf8_environment_name_falls_back_with_the_original_arguments() {
    let fixture = Fixture::new();
    fixture.publish_key();
    let output = fixture
        .command()
        .env(
            OsStr::from_bytes(b"BAD\xffNAME"),
            OsStr::from_bytes(b"value"),
        )
        .args(["issue", "list"])
        .output()
        .unwrap();
    assert_fallback(&fixture, &output, &["issue", "list"]);
}

#[test]
fn a_non_utf8_current_folder_falls_back_skipped_on_macos_where_the_file_system_refuses_the_name() {
    if cfg!(target_os = "macos") {
        return;
    }
    let fixture = Fixture::new();
    fixture.publish_key();
    let folder = fixture
        .temp
        .path()
        .join(OsStr::from_bytes(b"bad\xff-folder"));
    fs::create_dir(&folder).unwrap();
    let output = fixture
        .command()
        .current_dir(&folder)
        .args(["issue", "list"])
        .output()
        .unwrap();
    assert_fallback(&fixture, &output, &["issue", "list"]);
}

#[test]
fn mcp_hook_and_version_arguments_fall_back_with_the_original_arguments() {
    for argument in ["--mcp", "--hook", "--version", "-v"] {
        let fixture = Fixture::new();
        fixture.publish_key();
        let output = fixture.run(&[argument]);
        assert_fallback(&fixture, &output, &[argument]);
    }
}

#[test]
fn forge_daemon_zero_falls_back_without_contacting_the_daemon() {
    let fixture = Fixture::new();
    fixture.publish_key();
    let (address, _) = fixture.endpoint();
    let listener = UnixListener::bind(&address).unwrap();
    listener.set_nonblocking(true).unwrap();
    let output = fixture
        .command()
        .env("FORGE_DAEMON", "0")
        .args(["issue", "list"])
        .output()
        .unwrap();
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn forge_daemon_unset_or_non_zero_uses_the_daemon() {
    for value in [None, Some("1"), Some("true")] {
        let (fixture, daemon) = served_fixture(Behavior::Done);
        let mut command = fixture.command();
        if let Some(value) = value {
            command.env("FORGE_DAEMON", value);
        } else {
            command.env_remove("FORGE_DAEMON");
        }
        let output = command.args(["issue", "list"]).output().unwrap();
        assert_eq!(output.status.code(), Some(73));
        assert_eq!(output.stdout, DONE_TEXT.as_bytes());
        assert!(!fixture.arguments_file.exists());
        assert_eq!(daemon.join(), vec!["hello", "cli"]);
    }
}

#[test]
fn missing_device_root_and_home_falls_back_with_the_original_arguments() {
    let fixture = Fixture::new();
    let output = fixture
        .command()
        .env_remove("FORGE_DEVICE_ROOT")
        .env_remove("HOME")
        .args(["issue", "list"])
        .output()
        .unwrap();
    assert_fallback(&fixture, &output, &["issue", "list"]);
}

#[test]
fn stdout_closed_early_exits_one_and_never_runs_node() {
    let (fixture, daemon) = served_fixture(Behavior::Done);
    let (reader, writer) = std::io::pipe().unwrap();
    drop(reader);
    let status = fixture
        .command()
        .arg("issue")
        .stdout(writer)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(1));
    assert!(!fixture.arguments_file.exists());
    assert_eq!(daemon.join(), vec!["hello", "cli"]);
}

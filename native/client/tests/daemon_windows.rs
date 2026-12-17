#![cfg(windows)]

use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::env;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_PIPE_CONNECTED, GetLastError, HANDLE, INVALID_HANDLE_VALUE, LocalFree,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    GetNamedSecurityInfoW, SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows_sys::Win32::Security::{
    DACL_SECURITY_INFORMATION, GetTokenInformation, InitializeSecurityDescriptor,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SECURITY_DESCRIPTOR,
    SetFileSecurityW, SetKernelObjectSecurity, SetSecurityDescriptorDacl, TOKEN_QUERY, TOKEN_USER,
    TokenUser, UNPROTECTED_DACL_SECURITY_INFORMATION,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_READ_ATTRIBUTES, PIPE_ACCESS_DUPLEX, READ_CONTROL, WRITE_DAC,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows_sys::Win32::System::SystemServices::SECURITY_DESCRIPTOR_REVISION;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

static NEXT_DIRECTORY: AtomicUsize = AtomicUsize::new(0);
static USER_SID: OnceLock<String> = OnceLock::new();

const KEY: [u8; 32] = [0xab; 32];
const DONE_TEXT: &str = "done héllo  💥\n";
const PROTECTED_DACL: u32 = DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;
const WAIT: Duration = Duration::from_secs(5);
const NODE_SCRIPT: &str = r#"import fs from "node:fs";
fs.writeFileSync(process.env.FORGE_FAKE_NODE_ARGS, JSON.stringify(process.argv.slice(2)));
"#;

type HmacSha256 = Hmac<Sha256>;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn wide_path(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn token_information(token: HANDLE) -> Vec<usize> {
    let mut needed = 0u32;
    unsafe {
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
    }
    assert_ne!(needed, 0);
    let length = needed as usize;
    let mut buffer = vec![0usize; length.div_ceil(size_of::<usize>())];
    let written = buffer.len() * size_of::<usize>();
    assert_ne!(
        unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                written as u32,
                &mut needed,
            )
        },
        0
    );
    buffer
}

fn wide_string(pointer: *mut u16) -> String {
    unsafe {
        let mut length = 0usize;
        while *pointer.add(length) != 0 {
            length += 1;
        }
        let text = String::from_utf16(std::slice::from_raw_parts(pointer, length)).unwrap();
        LocalFree(pointer.cast());
        text
    }
}

fn current_sid() -> String {
    let mut token = std::ptr::null_mut();
    assert_ne!(
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) },
        0
    );
    let sid = unsafe {
        let buffer = token_information(token);
        let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
        let mut text = std::ptr::null_mut();
        assert_ne!(ConvertSidToStringSidW(user.User.Sid, &mut text), 0);
        wide_string(text)
    };
    unsafe {
        CloseHandle(token);
    }
    sid
}

fn user_sid() -> &'static str {
    USER_SID.get_or_init(current_sid)
}

fn with_sddl(sddl: &str, apply: impl FnOnce(PSECURITY_DESCRIPTOR) -> i32) {
    let source = wide(sddl);
    let mut descriptor = std::ptr::null_mut();
    assert_ne!(
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                source.as_ptr(),
                1,
                &mut descriptor,
                std::ptr::null_mut(),
            )
        },
        0
    );
    let applied = apply(descriptor);
    unsafe {
        LocalFree(descriptor.cast());
    }
    assert_ne!(applied, 0);
}

fn apply_sddl(path: &Path, sddl: &str) {
    let name = wide_path(path);
    with_sddl(sddl, |descriptor| unsafe {
        SetFileSecurityW(name.as_ptr(), PROTECTED_DACL, descriptor)
    });
}

fn folder_sddl() -> String {
    format!("D:P(A;OICI;FA;;;{})", user_sid())
}

fn protect_junction(path: &Path) {
    let junction = File::options()
        .access_mode(WRITE_DAC | READ_CONTROL | FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .unwrap();
    let attributes = junction.metadata().unwrap().file_attributes();
    assert_ne!(attributes & FILE_ATTRIBUTE_REPARSE_POINT, 0);
    with_sddl(&folder_sddl(), |descriptor| unsafe {
        SetKernelObjectSecurity(junction.as_raw_handle() as _, PROTECTED_DACL, descriptor)
    });
}

fn remove_protection(path: &Path) {
    let name = wide_path(path);
    let mut dacl = std::ptr::null_mut();
    let mut descriptor = std::ptr::null_mut();
    let read = unsafe {
        GetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    assert_eq!(read, 0);
    let applied = unsafe {
        SetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | UNPROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            dacl,
            std::ptr::null(),
        )
    };
    unsafe {
        LocalFree(descriptor.cast());
    }
    assert_eq!(applied, 0);
}

fn apply_null_dacl(path: &Path) {
    let mut descriptor = SECURITY_DESCRIPTOR::default();
    let raw = &mut descriptor as *mut SECURITY_DESCRIPTOR as PSECURITY_DESCRIPTOR;
    assert_ne!(
        unsafe { InitializeSecurityDescriptor(raw, SECURITY_DESCRIPTOR_REVISION) },
        0
    );
    assert_ne!(
        unsafe { SetSecurityDescriptorDacl(raw, 1, std::ptr::null(), 0) },
        0
    );
    let name = wide_path(path);
    assert_ne!(
        unsafe {
            SetFileSecurityW(
                name.as_ptr(),
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                raw,
            )
        },
        0
    );
}

fn protect_folder(path: &Path) {
    apply_sddl(path, &folder_sddl());
}

fn protect_file(path: &Path) {
    apply_sddl(path, &format!("D:P(A;;FA;;;{})", user_sid()));
}

fn plain_temp() -> PathBuf {
    PathBuf::from(env::temp_dir().to_str().unwrap().replace('/', "\\"))
}

struct TempDirectory(PathBuf);

impl TempDirectory {
    fn new() -> Self {
        let path = plain_temp().join(format!(
            "forge-native-daemon-{}-{}",
            std::process::id(),
            NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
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
        r#"{"name":"@southbrick/forge","version":"0.0.0","type":"module"}"#,
    )
    .unwrap();
    fs::write(package.join("dist/bin/forge.js"), NODE_SCRIPT).unwrap();
    fs::write(package.join("dist/src/version.js"), "").unwrap();
}

fn copy_executable(source: impl AsRef<Path>, target: &Path) {
    if fs::hard_link(&source, target).is_err() {
        fs::write(target, fs::read(source).unwrap()).unwrap();
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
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

fn endpoint(device: &str, package: &Path) -> (String, String) {
    let build = format!("0.0.0\0\0false\0{}", build_modified(package));
    let digest = Sha256::digest(format!("{device}\0{build}").as_bytes());
    let id = hex_lower(&digest[..12]);
    (
        format!("\\\\.\\pipe\\forge-daemon-{id}"),
        format!("{device}\\daemon-{id}.key"),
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
    arguments_file: PathBuf,
    device: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = TempDirectory::new();
        let package = temp.path().join("package");
        write_package(&package);
        let program_directory = package.join("program");
        fs::create_dir(&program_directory).unwrap();
        let program = program_directory.join("forge-native.exe");
        copy_executable(env!("CARGO_BIN_EXE_forge-native"), &program);
        let device = temp.path().join("d");
        fs::create_dir(&device).unwrap();
        protect_folder(&device);
        Self {
            arguments_file: temp.path().join("arguments"),
            temp,
            package,
            program,
            device,
        }
    }

    fn device_text(&self) -> String {
        self.device.to_str().unwrap().to_owned()
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command
            .env_remove("FORGE_DAEMON")
            .env("FORGE_DEVICE_ROOT", self.device_text())
            .env("FORGE_FAKE_NODE_ARGS", &self.arguments_file);
        command
    }

    fn run(&self, arguments: &[&str]) -> Output {
        output_with_limit(self.command().args(arguments))
    }

    fn endpoint(&self) -> (String, String) {
        endpoint(&self.device_text(), &self.package)
    }

    fn publish_key(&self) -> String {
        let (_, key_path) = self.endpoint();
        fs::write(&key_path, hex_lower(&KEY)).unwrap();
        key_path
    }

    fn publish_explicit_key(&self) -> String {
        let path = self.publish_key();
        protect_file(Path::new(&path));
        path
    }

    fn fallback_arguments(&self) -> Vec<String> {
        serde_json::from_str(&fs::read_to_string(&self.arguments_file).unwrap()).unwrap()
    }
}

fn output_with_limit(command: &mut Command) -> Output {
    let child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = sender.send(child.wait_with_output());
    });
    receiver.recv_timeout(WAIT).unwrap().unwrap()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn assert_fallback(fixture: &Fixture, output: &Output, arguments: &[&str]) {
    assert!(output.status.success(), "{}", stderr(output));
    assert_eq!(fixture.fallback_arguments(), arguments);
}

fn write_frame(stream: &mut File, value: &Value) {
    let body = serde_json::to_vec(value).unwrap();
    stream
        .write_all(&(body.len() as u32).to_le_bytes())
        .unwrap();
    stream.write_all(&body).unwrap();
}

fn read_frame(stream: &mut File) -> Option<Value> {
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

#[derive(Clone, Copy)]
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
    address: String,
    frames: Arc<Mutex<Vec<Value>>>,
    finished: mpsc::Receiver<()>,
}

impl FakeDaemon {
    fn assert_never_contacted(self) {
        let probe = File::options()
            .read(true)
            .write(true)
            .open(&self.address)
            .expect("the daemon was contacted");
        drop(probe);
        assert!(self.join().is_empty());
    }

    fn join(self) -> Vec<Value> {
        self.finished.recv_timeout(WAIT).unwrap();
        self.frames.lock().unwrap().clone()
    }

    fn kinds(self) -> Vec<String> {
        self.join()
            .iter()
            .filter_map(|frame| frame.get("kind")?.as_str().map(str::to_owned))
            .collect()
    }
}

fn serve(address: &str, behavior: Behavior) -> FakeDaemon {
    let name = wide(address);
    let frames = Arc::new(Mutex::new(Vec::new()));
    let server_frames = Arc::clone(&frames);
    let (ready, created) = mpsc::channel();
    let (done, finished) = mpsc::channel();
    thread::spawn(move || {
        let raw = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                65536,
                65536,
                0,
                std::ptr::null(),
            )
        };
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            let _ = ready.send(false);
            return;
        }
        let _ = ready.send(true);
        let mut stream = unsafe { File::from_raw_handle(raw as _) };
        let connected =
            unsafe { ConnectNamedPipe(stream.as_raw_handle() as _, std::ptr::null_mut()) };
        if connected == 0 && unsafe { GetLastError() } != ERROR_PIPE_CONNECTED {
            let _ = done.send(());
            return;
        }
        match behavior {
            Behavior::Close => {}
            Behavior::Oversized => {
                stream
                    .write_all(&(64 * 1024 * 1024u32 + 1).to_le_bytes())
                    .unwrap();
                let _ = stream.read_to_end(&mut Vec::new());
            }
            Behavior::InvalidJson => {
                let body = b"not-json";
                stream
                    .write_all(&(body.len() as u32).to_le_bytes())
                    .unwrap();
                stream.write_all(body).unwrap();
            }
            _ => {
                if let Some(hello) = read_frame(&mut stream) {
                    server_frames.lock().unwrap().push(hello.clone());
                    let client_nonce = hello.get("nonce").unwrap().as_str().unwrap();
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
                            "nonce": "server-nonce",
                            "proof": server_proof,
                        }),
                    );
                    if let Some(request) = read_frame(&mut stream) {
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
                    }
                }
            }
        }
        let _ = done.send(());
    });
    assert!(created.recv_timeout(WAIT).unwrap());
    FakeDaemon {
        address: address.to_owned(),
        frames,
        finished,
    }
}

fn served_fixture(behavior: Behavior, explicit: bool) -> (Fixture, FakeDaemon) {
    let fixture = Fixture::new();
    if explicit {
        fixture.publish_explicit_key();
    } else {
        fixture.publish_key();
    }
    let (address, _) = fixture.endpoint();
    let daemon = serve(&address, behavior);
    (fixture, daemon)
}

#[test]
fn done_writes_non_ascii_output_exits_nonzero_and_never_runs_node_with_an_explicit_key_entry() {
    let (fixture, daemon) = served_fixture(Behavior::Done, true);
    let output = fixture.run(&["issue", "show", "id"]);
    assert_eq!(output.status.code(), Some(73));
    assert_eq!(output.stdout, DONE_TEXT.as_bytes());
    assert!(!fixture.arguments_file.exists());
    let frames = daemon.join();
    assert_eq!(frames.len(), 2);
    assert!(
        frames[1]
            .get("env")
            .and_then(Value::as_object)
            .unwrap()
            .keys()
            .all(|name| !name.starts_with('='))
    );
}

#[test]
fn done_accepts_a_key_entry_inherited_from_the_protected_folder() {
    let (fixture, daemon) = served_fixture(Behavior::Done, false);
    let output = fixture.run(&["issue", "list"]);
    assert_eq!(output.status.code(), Some(73));
    assert_eq!(output.stdout, DONE_TEXT.as_bytes());
    assert!(!fixture.arguments_file.exists());
    assert_eq!(daemon.kinds(), vec!["hello", "cli"]);
}

#[test]
fn a_device_root_name_in_another_case_still_selects_that_device() {
    let (fixture, daemon) = served_fixture(Behavior::Done, true);
    let mut command = Command::new(&fixture.program);
    command
        .env_remove("FORGE_DAEMON")
        .env("forge_device_root", fixture.device_text())
        .env("FORGE_FAKE_NODE_ARGS", &fixture.arguments_file);
    let output = output_with_limit(command.args(["issue", "list"]));
    assert_eq!(output.status.code(), Some(73));
    assert_eq!(daemon.kinds(), vec!["hello", "cli"]);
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
    assert_eq!(daemon.kinds(), vec!["hello", "cli"]);
}

#[test]
fn decline_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::Decline, true);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.kinds(), vec!["hello", "cli"]);
}

#[test]
fn a_wrong_proof_falls_back_and_never_sends_the_environment() {
    let (fixture, daemon) = served_fixture(Behavior::WrongProof, true);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.kinds(), vec!["hello"]);
}

#[test]
fn a_connection_closed_early_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::Close, true);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.kinds(), Vec::<String>::new());
}

#[test]
fn an_oversized_frame_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::Oversized, true);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.kinds(), Vec::<String>::new());
}

#[test]
fn invalid_json_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::InvalidJson, true);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.kinds(), Vec::<String>::new());
}

#[test]
fn an_uppercase_proof_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::UppercaseProof, true);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.kinds(), vec!["hello"]);
}

#[test]
fn a_non_integer_exit_code_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::NonInteger, true);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    assert_eq!(daemon.kinds(), vec!["hello", "cli"]);
}

#[test]
fn a_missing_pipe_falls_back_with_the_original_arguments() {
    let fixture = Fixture::new();
    fixture.publish_explicit_key();
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
}

fn refused_key(mutate: impl FnOnce(&Fixture, &str)) {
    let (fixture, daemon) = served_fixture(Behavior::Done, true);
    mutate(&fixture, &fixture.endpoint().1);
    let output = fixture.run(&["issue", "list"]);
    assert_fallback(&fixture, &output, &["issue", "list"]);
    daemon.assert_never_contacted();
}

#[test]
fn an_extra_allow_entry_for_everyone_refuses_the_key() {
    refused_key(|_, key_path| {
        apply_sddl(
            Path::new(key_path),
            &format!("D:P(A;;FA;;;{})(A;;FA;;;WD)", user_sid()),
        );
    });
}

#[test]
fn a_deny_entry_refuses_the_key() {
    refused_key(|_, key_path| {
        apply_sddl(
            Path::new(key_path),
            &format!("D:P(D;;SD;;;WD)(A;;FA;;;{})", user_sid()),
        );
    });
}

#[test]
fn a_read_only_mask_refuses_the_key() {
    refused_key(|_, key_path| {
        apply_sddl(Path::new(key_path), &format!("D:P(A;;FR;;;{})", user_sid()));
    });
}

#[test]
fn an_unprotected_folder_refuses_the_key() {
    refused_key(|fixture, _| {
        protect_file(fixture.temp.path());
        remove_protection(&fixture.device);
    });
}

#[test]
fn folder_inheritance_other_than_object_and_container_refuses_the_key() {
    refused_key(|fixture, _| {
        apply_sddl(&fixture.device, &format!("D:P(A;;FA;;;{})", user_sid()));
    });
}

#[test]
fn a_null_dacl_refuses_the_key() {
    refused_key(|_, key_path| apply_null_dacl(Path::new(key_path)));
}

#[test]
fn a_key_with_two_links_refuses_the_key() {
    refused_key(|fixture, key_path| {
        fs::hard_link(key_path, fixture.temp.path().join("second-key")).unwrap();
    });
}

#[test]
fn a_reparse_point_folder_refuses_the_key() {
    let fixture = Fixture::new();
    let target = fixture.temp.path().join("target");
    fs::create_dir(&target).unwrap();
    protect_folder(&target);
    let junction = fixture.temp.path().join("junction");
    let output = output_with_limit(
        Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&junction)
            .arg(&target),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    protect_junction(&junction);
    let (address, key_path) = endpoint(junction.to_str().unwrap(), &fixture.package);
    fs::write(&key_path, hex_lower(&KEY)).unwrap();
    let daemon = serve(&address, Behavior::Done);
    let mut command = fixture.command();
    command.env("FORGE_DEVICE_ROOT", &junction);
    let output = output_with_limit(command.args(["issue", "list"]));
    assert_fallback(&fixture, &output, &["issue", "list"]);
    daemon.assert_never_contacted();
}

#[test]
fn a_key_over_64_bytes_refuses_the_key() {
    refused_key(|_, key_path| {
        fs::write(key_path, hex_lower(&KEY) + "a").unwrap();
        protect_file(Path::new(key_path));
    });
}

#[test]
fn uppercase_hex_refuses_the_key() {
    refused_key(|_, key_path| {
        fs::write(key_path, hex_lower(&KEY).to_uppercase()).unwrap();
        protect_file(Path::new(key_path));
    });
}

#[test]
fn mcp_hook_and_version_arguments_fall_back_with_the_original_arguments() {
    for argument in ["--mcp", "--hook", "--version", "-v"] {
        let (fixture, daemon) = served_fixture(Behavior::Done, true);
        let output = fixture.run(&[argument]);
        assert_fallback(&fixture, &output, &[argument]);
        daemon.assert_never_contacted();
    }
}

#[test]
fn forge_daemon_zero_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::Done, true);
    let mut command = fixture.command();
    command.env("FORGE_DAEMON", "0");
    let output = output_with_limit(command.args(["issue", "list"]));
    assert_fallback(&fixture, &output, &["issue", "list"]);
    daemon.assert_never_contacted();
}

#[test]
fn forge_daemon_unset_or_non_zero_uses_the_daemon() {
    for value in [None, Some("1"), Some("true")] {
        let (fixture, daemon) = served_fixture(Behavior::Done, true);
        let mut command = fixture.command();
        if let Some(value) = value {
            command.env("FORGE_DAEMON", value);
        } else {
            command.env_remove("FORGE_DAEMON");
        }
        let output = output_with_limit(command.args(["issue", "list"]));
        assert_eq!(output.status.code(), Some(73));
        assert_eq!(output.stdout, DONE_TEXT.as_bytes());
        assert!(!fixture.arguments_file.exists());
        assert_eq!(daemon.kinds(), vec!["hello", "cli"]);
    }
}

#[test]
fn a_relative_forward_slash_or_dot_device_root_falls_back() {
    for spelling in [
        "d",
        "{temp}/d",
        "{temp}\\x\\..\\d",
        "{temp}\\.\\d",
        "{temp}\\d\\",
    ] {
        let fixture = Fixture::new();
        let root = spelling.replace("{temp}", fixture.temp.path().to_str().unwrap());
        let (address, key_path) = endpoint(&root, &fixture.package);
        let key = fixture
            .device
            .join(Path::new(&key_path).file_name().unwrap());
        fs::write(&key, hex_lower(&KEY)).unwrap();
        protect_file(&key);
        let daemon = serve(&address, Behavior::Done);
        let mut command = fixture.command();
        command
            .env("FORGE_DEVICE_ROOT", &root)
            .current_dir(fixture.temp.path());
        let output = output_with_limit(command.args(["issue", "list"]));
        assert_fallback(&fixture, &output, &["issue", "list"]);
        daemon.assert_never_contacted();
    }
}

#[test]
fn a_non_unicode_argument_falls_back_with_the_original_argument() {
    let (fixture, daemon) = served_fixture(Behavior::Done, true);
    let argument = OsString::from_wide(&[0xd800]);
    let output = output_with_limit(fixture.command().arg(&argument));
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(
        fs::read_to_string(&fixture.arguments_file).unwrap(),
        "[\"\u{fffd}\"]"
    );
    daemon.assert_never_contacted();
}

#[test]
fn a_non_unicode_environment_name_or_value_falls_back_with_the_original_arguments() {
    for (name, value) in [
        (OsString::from_wide(&[0xd800]), OsString::from("value")),
        (
            OsString::from("FORGE_TEST_VALUE"),
            OsString::from_wide(&[0xd800]),
        ),
    ] {
        let (fixture, daemon) = served_fixture(Behavior::Done, true);
        let mut command = fixture.command();
        command.env(name, value);
        let output = output_with_limit(command.args(["issue", "list"]));
        assert_fallback(&fixture, &output, &["issue", "list"]);
        daemon.assert_never_contacted();
    }
}

#[test]
fn a_non_unicode_current_folder_falls_back_with_the_original_arguments() {
    let (fixture, daemon) = served_fixture(Behavior::Done, true);
    let cwd = fixture.temp.path().join(OsString::from_wide(&[0xd800]));
    fs::create_dir(&cwd).unwrap();
    let mut command = fixture.command();
    command.current_dir(cwd);
    let output = output_with_limit(command.args(["issue", "list"]));
    assert_fallback(&fixture, &output, &["issue", "list"]);
    daemon.assert_never_contacted();
}

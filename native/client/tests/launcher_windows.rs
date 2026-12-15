#![cfg(windows)]

use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::ffi::OsStringExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, ExitStatus, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Console::{CTRL_BREAK_EVENT, GenerateConsoleCtrlEvent};
use windows_sys::Win32::System::Threading::{
    CREATE_NEW_PROCESS_GROUP, OpenProcess, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    TerminateProcess, WaitForSingleObject,
};

static NEXT_DIRECTORY: AtomicUsize = AtomicUsize::new(0);

const NODE_SCRIPT: &str = r##"
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const mode = process.env.FORGE_FAKE_NODE_MODE || "args";
if (mode === "args") {
  const args = process.argv.slice(2);
  const head = Buffer.alloc(4 + args.length * 4);
  head.writeUInt32LE(args.length, 0);
  const bodies = args.map((arg, index) => {
    head.writeUInt32LE(arg.length, 4 + index * 4);
    const body = Buffer.alloc(arg.length * 2);
    for (let index = 0; index < arg.length; index += 1)
      body.writeUInt16LE(arg.charCodeAt(index), index * 2);
    return body;
  });
  fs.writeFileSync(process.env.FORGE_FAKE_NODE_ARGS, Buffer.concat([head, ...bodies]));
} else if (mode === "io") {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    fs.writeFileSync(process.env.FORGE_FAKE_NODE_STDIN, Buffer.concat(chunks));
    process.stdout.write("stdout-text");
    process.stderr.write("stderr-text");
    process.exitCode = 7;
  });
} else if (mode === "stay") {
  process.stdout.write(`${process.pid}\n`);
  setInterval(() => {}, 1000);
} else if (mode === "break") {
  process.on("SIGBREAK", () => {
    fs.writeFileSync(process.env.FORGE_FAKE_NODE_BREAK, "break");
    process.exit(42);
  });
  process.stdout.write("ready\n");
  setInterval(() => {}, 1000);
} else if (mode === "detached") {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  process.stdout.write(`${process.pid} ${child.pid}\n`);
  if (process.env.FORGE_FAKE_NODE_WAIT === "1") setInterval(() => {}, 1000);
}
const exitText = process.env.FORGE_FAKE_NODE_EXIT;
if (exitText !== undefined && mode !== "io" && mode !== "stay" && mode !== "break" && !(mode === "detached" && process.env.FORGE_FAKE_NODE_WAIT === "1"))
  process.exit(Number(exitText));
"##;

struct TempDirectory(PathBuf);

impl TempDirectory {
    fn new() -> Self {
        let path = env::temp_dir().join(format!(
            "forge-native-test-{}-{}",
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
    let entry = package.join("dist").join("bin");
    fs::create_dir_all(&entry).unwrap();
    fs::write(
        package.join("package.json"),
        r#"{"name":"forge-workflow","version":"0.0.0"}"#,
    )
    .unwrap();
    fs::write(entry.join("forge.js"), NODE_SCRIPT).unwrap();
}

fn copy_executable(source: impl AsRef<Path>, target: &Path) {
    if fs::hard_link(&source, target).is_err() {
        fs::write(target, fs::read(source).unwrap()).unwrap();
    }
}

fn node_path() -> PathBuf {
    let paths = env::var_os("PATH").unwrap_or_default();
    for directory in env::split_paths(&paths) {
        let candidate = directory.join("node.exe");
        if candidate.is_file() {
            return candidate;
        }
    }
    panic!("node.exe is missing from PATH");
}

struct Fixture {
    temp: TempDirectory,
    package: PathBuf,
    program: PathBuf,
    arguments_file: PathBuf,
    stdin_file: PathBuf,
    break_file: PathBuf,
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
        Self {
            arguments_file: temp.path().join("arguments"),
            stdin_file: temp.path().join("stdin"),
            break_file: temp.path().join("break"),
            temp,
            package,
            program,
        }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command
            .env("FORGE_FAKE_NODE_MODE", "args")
            .env("FORGE_FAKE_NODE_ARGS", &self.arguments_file)
            .env("FORGE_FAKE_NODE_STDIN", &self.stdin_file)
            .env("FORGE_FAKE_NODE_BREAK", &self.break_file)
            .env_remove("FORGE_FAKE_NODE_EXIT")
            .env_remove("FORGE_FAKE_NODE_WAIT")
            .env_remove("FORGE_NATIVE_PACKAGE");
        command
    }

    fn entry(&self) -> PathBuf {
        self.package.join("dist").join("bin").join("forge.js")
    }

    fn user_arguments(&self) -> Vec<Vec<u16>> {
        decode_arguments(&fs::read(&self.arguments_file).unwrap())
    }
}

fn decode_arguments(bytes: &[u8]) -> Vec<Vec<u16>> {
    let count = u32::from_le_bytes(bytes[0..4].try_into().unwrap()) as usize;
    let mut offset = 4 + count * 4;
    (0..count)
        .map(|index| {
            let length = u32::from_le_bytes(bytes[4 + index * 4..8 + index * 4].try_into().unwrap())
                as usize;
            let end = offset + length * 2;
            let units = bytes[offset..end]
                .as_chunks::<2>()
                .0
                .iter()
                .copied()
                .map(u16::from_le_bytes)
                .collect();
            offset = end;
            units
        })
        .collect()
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn stderr(output: &Output) -> String {
    String::from_utf8(output.stderr.clone()).unwrap()
}

fn read_line_with_limit(stdout: ChildStdout) -> String {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut line = String::new();
        let result = BufReader::new(stdout).read_line(&mut line).map(|_| line);
        let _ = sender.send(result);
    });
    receiver
        .recv_timeout(Duration::from_secs(5))
        .unwrap()
        .unwrap()
}

struct ProcessHandle(HANDLE);

impl ProcessHandle {
    fn open(process_id: u32, access: u32) -> Option<Self> {
        let raw = unsafe { OpenProcess(access, 0, process_id) };
        (!raw.is_null()).then_some(Self(raw))
    }

    fn wait(&self, milliseconds: u32) -> u32 {
        unsafe { WaitForSingleObject(self.0, milliseconds) }
    }

    fn terminate(&self) {
        assert_ne!(unsafe { TerminateProcess(self.0, 1) }, 0);
    }
}

impl Drop for ProcessHandle {
    fn drop(&mut self) {
        assert_ne!(unsafe { CloseHandle(self.0) }, 0);
    }
}

fn wait_child_with_limit(child: &mut Child, milliseconds: u32) -> Option<ExitStatus> {
    let process = ProcessHandle::open(child.id(), PROCESS_SYNCHRONIZE).unwrap();
    match process.wait(milliseconds) {
        WAIT_OBJECT_0 => Some(child.wait().unwrap()),
        WAIT_TIMEOUT => None,
        value => panic!("process wait returned {value}"),
    }
}

fn process_pair(text: &str) -> (u32, u32) {
    let mut parts = text.split_whitespace();
    let node = parts.next().unwrap().parse().unwrap();
    let detached = parts.next().unwrap().parse().unwrap();
    (node, detached)
}

fn open_process(process_id: u32) -> ProcessHandle {
    ProcessHandle::open(process_id, PROCESS_SYNCHRONIZE | PROCESS_TERMINATE).unwrap()
}

fn stop_detached(process: &ProcessHandle) {
    process.terminate();
    assert_eq!(process.wait(5_000), WAIT_OBJECT_0);
}

#[test]
fn arguments_with_windows_edge_cases_arrive_unchanged() {
    let fixture = Fixture::new();
    let arguments = [
        "",
        "two words",
        "quote \" inside",
        "trailing\\",
        "two trailing\\\\",
        "backslash before quote \\\" end",
        "first line\nsecond line",
        "héllo 💥",
    ];
    let output = fixture.command().args(arguments).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let expected = arguments
        .iter()
        .map(|argument| wide(argument))
        .collect::<Vec<_>>();
    assert_eq!(fixture.user_arguments(), expected);
}

#[test]
fn an_unpaired_surrogate_reaches_node_as_when_started_directly() {
    let fixture = Fixture::new();
    let argument = OsString::from_wide(&[u16::from(b'a'), 0xd800, u16::from(b'z')]);
    let native = fixture.command().arg(&argument).output().unwrap();
    assert_eq!(native.status.code(), Some(0), "{}", stderr(&native));
    let through_launcher = fs::read(&fixture.arguments_file).unwrap();
    fs::remove_file(&fixture.arguments_file).unwrap();
    let direct = Command::new(node_path())
        .arg(fixture.entry())
        .arg(&argument)
        .env("FORGE_FAKE_NODE_MODE", "args")
        .env("FORGE_FAKE_NODE_ARGS", &fixture.arguments_file)
        .env_remove("FORGE_FAKE_NODE_EXIT")
        .env_remove("FORGE_FAKE_NODE_WAIT")
        .output()
        .unwrap();
    assert_eq!(direct.status.code(), Some(0), "{}", stderr(&direct));
    assert_eq!(through_launcher, fs::read(&fixture.arguments_file).unwrap());
    assert_eq!(
        fixture.user_arguments(),
        vec![vec![u16::from(b'a'), 0xd800, u16::from(b'z')]]
    );
}

#[test]
fn standard_streams_and_exit_codes_pass_through() {
    let fixture = Fixture::new();
    let mut child = fixture
        .command()
        .env("FORGE_FAKE_NODE_MODE", "io")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"input bytes\x00\xff")
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(7));
    assert_eq!(output.stdout, b"stdout-text");
    assert_eq!(output.stderr, b"stderr-text");
    assert_eq!(
        fs::read(&fixture.stdin_file).unwrap(),
        b"input bytes\x00\xff"
    );
    for (text, expected) in [("0", 0), ("3221225786", 0xc000013au32 as i32)] {
        let output = fixture
            .command()
            .env("FORGE_FAKE_NODE_EXIT", text)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(expected), "{}", stderr(&output));
    }
}

#[test]
fn ctrl_break_reaches_node_and_the_launcher_returns_nodes_exit_code() {
    let fixture = Fixture::new();
    let mut command = fixture.command();
    command
        .env("FORGE_FAKE_NODE_MODE", "break")
        .stdout(Stdio::piped())
        .creation_flags(CREATE_NEW_PROCESS_GROUP);
    let mut child = command.spawn().unwrap();
    let line = read_line_with_limit(child.stdout.take().unwrap());
    assert_eq!(line, "ready\n");
    assert_ne!(
        unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, child.id()) },
        0
    );
    let Some(status) = wait_child_with_limit(&mut child, 5_000) else {
        let _ = child.kill();
        let _ = child.wait();
        panic!("the launcher did not exit after Ctrl-Break");
    };
    assert_eq!(status.code(), Some(42));
    assert_eq!(fs::read(&fixture.break_file).unwrap(), b"break");
}

#[test]
fn killing_the_launcher_ends_node() {
    let fixture = Fixture::new();
    let mut child = fixture
        .command()
        .env("FORGE_FAKE_NODE_MODE", "stay")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let line = read_line_with_limit(child.stdout.take().unwrap());
    let node = open_process(line.trim().parse().unwrap());
    child.kill().unwrap();
    assert!(wait_child_with_limit(&mut child, 5_000).is_some());
    assert_eq!(node.wait(5_000), WAIT_OBJECT_0);
}

#[test]
fn a_detached_process_survives_a_normal_launcher_exit() {
    let fixture = Fixture::new();
    let output = fixture
        .command()
        .env("FORGE_FAKE_NODE_MODE", "detached")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let (_, detached) = process_pair(&String::from_utf8(output.stdout).unwrap());
    let detached = open_process(detached);
    assert_eq!(detached.wait(250), WAIT_TIMEOUT);
    stop_detached(&detached);
}

#[test]
fn a_detached_process_survives_after_the_launcher_is_killed() {
    let fixture = Fixture::new();
    let mut child = fixture
        .command()
        .env("FORGE_FAKE_NODE_MODE", "detached")
        .env("FORGE_FAKE_NODE_WAIT", "1")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let line = read_line_with_limit(child.stdout.take().unwrap());
    let (node, detached) = process_pair(&line);
    let node = open_process(node);
    let detached = open_process(detached);
    child.kill().unwrap();
    assert!(wait_child_with_limit(&mut child, 5_000).is_some());
    assert_eq!(node.wait(5_000), WAIT_OBJECT_0);
    assert_eq!(detached.wait(250), WAIT_TIMEOUT);
    stop_detached(&detached);
}

#[test]
fn a_missing_package_reports_the_reinstall_remedy() {
    let temp = TempDirectory::new();
    let program = temp.path().join("forge-native.exe");
    copy_executable(env!("CARGO_BIN_EXE_forge-native"), &program);
    let output = Command::new(&program).output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(
        stderr(&output),
        "forge-native: the forge-workflow package is missing; reinstall forge-workflow\n"
    );
    assert!(!stderr(&output).contains('/'));
    assert!(!stderr(&output).contains('\\'));
}

#[test]
fn missing_node_reports_the_path_remedy() {
    let fixture = Fixture::new();
    let empty = fixture.temp.path().join("empty-path");
    fs::create_dir(&empty).unwrap();
    let output = fixture.command().env("PATH", &empty).output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(
        stderr(&output),
        "forge-native: node is missing or cannot be started; install Node.js and make sure node is on PATH\n"
    );
    assert!(!stderr(&output).contains('/'));
    assert!(!stderr(&output).contains('\\'));
}

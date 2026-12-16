#![cfg(unix)]

use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

static NEXT_DIRECTORY: AtomicUsize = AtomicUsize::new(0);

const NODE_SCRIPT: &str = "#!/bin/sh\ncase \"$FORGE_FAKE_NODE_MODE\" in\nargs)\nprintf '%s\\0' \"$@\" > \"$FORGE_FAKE_NODE_ARGS\"\n;;\nio)\ncat > \"$FORGE_FAKE_NODE_STDIN\"\nprintf 'stdout-text'\nprintf 'stderr-text' >&2\nexit 7\n;;\nsignal)\necho $$\nexec sleep 1000\n;;\nesac\n";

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
    fs::write(entry.join("forge.js"), "").unwrap();
}

fn first_argument(fixture: &Fixture) -> Vec<u8> {
    fs::read(&fixture.arguments_file)
        .unwrap()
        .split(|byte| *byte == 0)
        .next()
        .unwrap()
        .to_vec()
}

struct Fixture {
    temp: TempDirectory,
    program: PathBuf,
    node_directory: PathBuf,
    arguments_file: PathBuf,
    stdin_file: PathBuf,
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
        let node_directory = temp.path().join("node-bin");
        fs::create_dir(&node_directory).unwrap();
        let node = node_directory.join("node");
        fs::write(&node, NODE_SCRIPT).unwrap();
        let mut permissions = fs::metadata(&node).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&node, permissions).unwrap();
        let arguments_file = temp.path().join("arguments");
        let stdin_file = temp.path().join("stdin");
        Self {
            temp,
            program,
            node_directory,
            arguments_file,
            stdin_file,
        }
    }

    fn command(&self) -> Command {
        self.command_at(&self.program)
    }

    fn command_at(&self, program: &Path) -> Command {
        let mut command = Command::new(program);
        command
            .env("PATH", self.path())
            .env("FORGE_FAKE_NODE_MODE", "args")
            .env("FORGE_FAKE_NODE_ARGS", &self.arguments_file)
            .env_remove("FORGE_NATIVE_PACKAGE");
        command
    }

    fn path(&self) -> OsString {
        let existing = env::var_os("PATH").unwrap_or_default();
        let paths = [self.node_directory.clone()]
            .into_iter()
            .chain(env::split_paths(&existing));
        env::join_paths(paths).unwrap()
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

fn copy_executable(source: impl AsRef<Path>, target: &Path) {
    if fs::hard_link(&source, target).is_err() {
        fs::write(target, fs::read(source).unwrap()).unwrap();
    }
    let mut permissions = fs::metadata(target).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(target, permissions).unwrap();
}

fn bytes(arguments: &[&str]) -> Vec<Vec<u8>> {
    arguments
        .iter()
        .map(|argument| argument.as_bytes().to_vec())
        .collect()
}

fn stderr(output: &std::process::Output) -> String {
    String::from_utf8(output.stderr.clone()).unwrap()
}

#[test]
fn invalid_utf8_arguments_arrive_unchanged() {
    let fixture = Fixture::new();
    let argument = OsString::from_vec(vec![b'b', b'a', b'd', 0xff, 0xfe]);
    let output = fixture.command().arg(&argument).output().unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(
        fixture.user_arguments(),
        vec![vec![b'b', b'a', b'd', 0xff, 0xfe]]
    );
}

#[test]
fn empty_spaced_and_newline_arguments_arrive_unchanged() {
    let fixture = Fixture::new();
    let output = fixture
        .command()
        .arg("")
        .arg("two words")
        .arg("first line\nsecond line")
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(
        fixture.user_arguments(),
        bytes(&["", "two words", "first line\nsecond line"])
    );
}

#[test]
fn standard_streams_and_exit_code_pass_through() {
    let fixture = Fixture::new();
    let mut child = fixture
        .command()
        .env("FORGE_FAKE_NODE_MODE", "io")
        .env("FORGE_FAKE_NODE_STDIN", &fixture.stdin_file)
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
}

#[test]
fn sigterm_reaches_the_replaced_process() {
    let fixture = Fixture::new();
    let mut child = fixture
        .command()
        .env("FORGE_FAKE_NODE_MODE", "signal")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut line = String::new();
    BufReader::new(stdout).read_line(&mut line).unwrap();
    assert_eq!(line.trim().parse::<u32>().unwrap(), child.id());
    let kill = Command::new("kill")
        .arg("-TERM")
        .arg(child.id().to_string())
        .status()
        .unwrap();
    assert!(kill.success());
    let status = child.wait().unwrap();
    assert_eq!(status.signal(), Some(15));
}

#[test]
fn a_symlinked_program_still_finds_its_package() {
    let fixture = Fixture::new();
    let links = fixture.temp.path().join("links");
    fs::create_dir(&links).unwrap();
    let link = links.join("forge-native");
    symlink(&fixture.program, &link).unwrap();
    let output = fixture
        .command_at(&link)
        .arg("through-link")
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(fixture.user_arguments(), bytes(&["through-link"]));
}

#[test]
fn forge_native_package_is_ignored() {
    let fixture = Fixture::new();
    let elsewhere = fixture.temp.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    let output = fixture
        .command()
        .env("FORGE_NATIVE_PACKAGE", &elsewhere)
        .arg("correct-package")
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(fixture.user_arguments(), bytes(&["correct-package"]));
}

#[test]
fn a_missing_package_reports_the_reinstall_remedy() {
    let temp = TempDirectory::new();
    let program = temp.path().join("forge-native");
    copy_executable(env!("CARGO_BIN_EXE_forge-native"), &program);
    let output = Command::new(&program).output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(
        stderr(&output),
        "forge-native: the forge-workflow package is missing; reinstall forge-workflow\n"
    );
    assert!(!stderr(&output).contains('/'));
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
}

#[test]
fn the_nearest_of_two_nested_packages_wins() {
    let fixture = Fixture::new();
    let outer = fixture.temp.path().join("nested-outer");
    let inner = outer.join("inner");
    write_package(&outer);
    write_package(&inner);
    let program_directory = inner.join("program");
    fs::create_dir(&program_directory).unwrap();
    let program = program_directory.join("forge-native");
    copy_executable(env!("CARGO_BIN_EXE_forge-native"), &program);
    let output = fixture.command_at(&program).output().unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    let entry = inner.join("dist").join("bin").join("forge.js");
    assert_eq!(
        first_argument(&fixture),
        entry
            .canonicalize()
            .unwrap()
            .as_os_str()
            .as_bytes()
            .to_vec()
    );
}

#[test]
fn a_nearer_folder_with_only_package_json_is_passed_over() {
    let fixture = Fixture::new();
    let outer = fixture.temp.path().join("pass-over-outer");
    write_package(&outer);
    let nearer = outer.join("nearer");
    fs::create_dir(&nearer).unwrap();
    fs::write(nearer.join("package.json"), "{}").unwrap();
    let program = nearer.join("forge-native");
    copy_executable(env!("CARGO_BIN_EXE_forge-native"), &program);
    let output = fixture.command_at(&program).output().unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    let entry = outer.join("dist").join("bin").join("forge.js");
    assert_eq!(
        first_argument(&fixture),
        entry
            .canonicalize()
            .unwrap()
            .as_os_str()
            .as_bytes()
            .to_vec()
    );
}

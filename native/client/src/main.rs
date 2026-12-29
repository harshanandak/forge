mod daemon;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod windows_key;

use std::env;
use std::ffi::{OsStr, OsString};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::process::exit;

fn main() {
    let arguments: Vec<OsString> = env::args_os().skip(1).collect();
    let Some(package) = find_package() else {
        eprintln!(
            "forge-native: the @southbrick/forge package is missing; reinstall @southbrick/forge"
        );
        exit(1);
    };
    let reply = use_daemon(&arguments)
        .then(|| daemon::call(&package, &arguments))
        .flatten();
    if let Some(daemon::Reply::Done(done)) = reply {
        let mut stdout = std::io::stdout().lock();
        if stdout.write_all(done.stdout.as_bytes()).is_err() || stdout.flush().is_err() {
            exit(1);
        }
        exit(done.exit_code);
    }
    let entry = package.join("dist").join("bin").join("forge.js");
    let mut node = Command::new("node");
    node.arg(entry).args(arguments);
    if matches!(reply, Some(daemon::Reply::Decline)) {
        node.env("FORGE_DAEMON", "0");
    }
    #[cfg(unix)]
    let _ = node.exec();
    #[cfg(windows)]
    if let Some(code) = windows::run_node(node) {
        exit(code as i32);
    }
    eprintln!(
        "forge-native: node is missing or cannot be started; install Node.js and make sure node is on PATH"
    );
    exit(1);
}

fn use_daemon(arguments: &[OsString]) -> bool {
    let first = arguments.first().map(|a| a.as_encoded_bytes());
    env::var_os("FORGE_DAEMON").as_deref() != Some(OsStr::new("0"))
        && !matches!(first, Some(b"--mcp" | b"--hook" | b"--version" | b"-v"))
}

fn find_package() -> Option<PathBuf> {
    let executable = env::current_exe().ok()?.canonicalize().ok()?;
    #[cfg(windows)]
    let executable = windows::without_verbatim_prefix(&executable);
    for directory in executable.parent()?.ancestors() {
        if is_package(directory) {
            return Some(directory.to_path_buf());
        }
    }
    None
}

fn is_package(directory: &Path) -> bool {
    directory
        .join("dist")
        .join("bin")
        .join("forge.js")
        .is_file()
        && directory.join("package.json").is_file()
}

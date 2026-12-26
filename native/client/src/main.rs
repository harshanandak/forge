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
#[cfg(unix)]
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
    if use_daemon(&arguments)
        && let Some(done) = daemon::call(&package, &arguments)
    {
        let mut stdout = std::io::stdout().lock();
        if stdout.write_all(done.stdout.as_bytes()).is_err() || stdout.flush().is_err() {
            exit(1);
        }
        exit(done.exit_code);
    }
    let entry = package.join("dist").join("bin").join("forge.js");
    #[cfg(unix)]
    let _ = Command::new("node").arg(entry).args(arguments).exec();
    #[cfg(windows)]
    if let Some(code) = windows::run_node(entry, arguments) {
        exit(code as i32);
    }
    eprintln!(
        "forge-native: node is missing or cannot be started; install Node.js and make sure node is on PATH"
    );
    exit(1);
}

fn use_daemon(arguments: &[OsString]) -> bool {
    let mut args = arguments.iter();
    while let Some(arg) = args.next() {
        let word = arg.as_encoded_bytes();
        if word == b"--input" {
            args.next();
        } else if !word.starts_with(b"-") {
            if word == b"device" || word.starts_with(b"device.") {
                return false;
            }
            break;
        }
    }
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

#[test]
fn device_commands_stay_in_foreground() {
    for args in [
        vec!["device", "list"],
        vec!["device.read"],
        vec!["--json", "device", "forget"],
        vec!["--input", "{}", "device", "choose"],
    ] {
        let arguments: Vec<_> = args.into_iter().map(OsString::from).collect();
        assert!(!use_daemon(&arguments));
    }
}

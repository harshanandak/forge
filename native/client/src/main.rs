use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, exit};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

fn main() {
    let arguments: Vec<OsString> = env::args_os().skip(1).collect();
    let Some(package) = find_package() else {
        eprintln!("forge-native: the forge-workflow package is missing; reinstall forge-workflow");
        exit(1);
    };
    let entry = package.join("dist").join("bin").join("forge.js");
    let _ = Command::new("node").arg(entry).args(arguments).exec();
    eprintln!(
        "forge-native: node is missing or cannot be started; install Node.js and make sure node is on PATH"
    );
    exit(1);
}

fn find_package() -> Option<PathBuf> {
    let executable = env::current_exe().ok()?.canonicalize().ok()?;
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

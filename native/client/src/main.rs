use std::env;
use std::ffi::OsString;
use std::fs;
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
    let entry = directory.join("dist").join("bin").join("forge.js");
    if !entry.is_file() {
        return false;
    }
    let Ok(text) = fs::read_to_string(directory.join("package.json")) else {
        return false;
    };
    package_name(&text).as_deref() == Some("forge-workflow")
}

fn package_name(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut depth = 0usize;
    let mut index = skip_space(bytes, 0);
    if bytes.get(index) != Some(&b'{') {
        return None;
    }
    let mut name = None;
    while index < bytes.len() {
        match bytes[index] {
            b'{' => {
                depth = depth.checked_add(1)?;
                index += 1;
            }
            b'}' => {
                depth = depth.checked_sub(1)?;
                index += 1;
            }
            b'"' => {
                let (value, after) = json_string(text, index)?;
                index = after;
                if depth == 1 && value == "name" {
                    let colon = skip_space(bytes, index);
                    if bytes.get(colon) == Some(&b':') {
                        let start = skip_space(bytes, colon + 1);
                        let (value, after) = json_string(text, start)?;
                        name = Some(value);
                        index = after;
                    }
                }
            }
            _ => index += 1,
        }
    }
    if depth == 0 { name } else { None }
}

fn skip_space(bytes: &[u8], mut index: usize) -> usize {
    while matches!(bytes.get(index), Some(b' ' | b'\n' | b'\r' | b'\t')) {
        index += 1;
    }
    index
}

fn json_string(text: &str, start: usize) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut output = Vec::new();
    let mut index = start + 1;
    loop {
        match *bytes.get(index)? {
            b'"' => {
                return String::from_utf8(output)
                    .ok()
                    .map(|value| (value, index + 1));
            }
            b'\\' => {
                let escape = *bytes.get(index + 1)?;
                match escape {
                    b'"' | b'\\' | b'/' => output.push(escape),
                    b'b' => output.push(8),
                    b'f' => output.push(12),
                    b'n' => output.push(b'\n'),
                    b'r' => output.push(b'\r'),
                    b't' => output.push(b'\t'),
                    b'u' => {
                        let first = hex4(bytes, index + 2)?;
                        let mut width = 6;
                        let scalar = if (0xd800..0xdc00).contains(&first) {
                            if bytes.get(index + 6) != Some(&b'\\')
                                || bytes.get(index + 7) != Some(&b'u')
                            {
                                return None;
                            }
                            let second = hex4(bytes, index + 8)?;
                            if !(0xdc00..0xe000).contains(&second) {
                                return None;
                            }
                            width = 12;
                            0x10000 + ((first - 0xd800) << 10) + second - 0xdc00
                        } else {
                            first
                        };
                        let mut encoded = [0u8; 4];
                        let text = char::from_u32(scalar)?.encode_utf8(&mut encoded);
                        output.extend_from_slice(text.as_bytes());
                        index += width;
                        continue;
                    }
                    _ => return None,
                }
                index += 2;
            }
            0..=0x1f => return None,
            byte => {
                output.push(byte);
                index += 1;
            }
        }
    }
}

fn hex4(bytes: &[u8], start: usize) -> Option<u32> {
    let mut value = 0u32;
    for index in start..start + 4 {
        value = value * 16 + char::from(*bytes.get(index)?).to_digit(16)?;
    }
    Some(value)
}

use std::path::Path;

pub fn read_daemon_key(_device_root: &Path, _key_path: &Path) -> Option<Vec<u8>> {
    None
}

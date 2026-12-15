use std::ffi::OsString;
use std::mem::size_of;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::{ChildExt, CommandExt};
use std::path::{Component, Path, PathBuf, Prefix};
use std::process::{Child, Command, Stdio};
use windows_sys::Win32::Foundation::{
    CloseHandle, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, SetHandleInformation, TRUE,
};
use windows_sys::Win32::System::Console::{
    CTRL_BREAK_EVENT, CTRL_C_EVENT, GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE,
    STD_OUTPUT_HANDLE, SetConsoleCtrlHandler,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{CREATE_SUSPENDED, ResumeThread};

struct Handle(HANDLE);

impl Handle {
    fn new(raw: HANDLE) -> Option<Self> {
        (!raw.is_null() && raw != INVALID_HANDLE_VALUE).then(|| Self(raw))
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        let closed = unsafe { CloseHandle(self.0) };
        assert_ne!(closed, 0);
    }
}

pub fn without_verbatim_prefix(path: &Path) -> PathBuf {
    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return path.to_path_buf();
    };
    let replacement = match prefix.kind() {
        Prefix::VerbatimDisk(letter) => OsString::from(format!("{}:", char::from(letter))),
        Prefix::VerbatimUNC(server, share) => {
            let mut replacement = OsString::from("\\\\");
            replacement.push(server);
            replacement.push("\\");
            replacement.push(share);
            replacement
        }
        _ => return path.to_path_buf(),
    };
    let mut converted = PathBuf::from(replacement);
    converted.push(components.as_path());
    converted
}

unsafe extern "system" fn console_ctrl(kind: u32) -> i32 {
    i32::from(kind == CTRL_C_EVENT || kind == CTRL_BREAK_EVENT)
}

fn install_console_handler() {
    let installed = unsafe { SetConsoleCtrlHandler(Some(console_ctrl), TRUE) };
    assert_ne!(installed, 0);
}

fn clear_standard_handle_inheritance() {
    for identifier in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        let handle = unsafe { GetStdHandle(identifier) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            continue;
        }
        let _ = unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
    }
}

fn create_job() -> Option<Handle> {
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    let job = Handle::new(raw)?;
    let mut information = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    information.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    let set = unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            &raw const information as _,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    (set != 0).then_some(job)
}

fn assign_job(job: &Handle, child: &Child) -> bool {
    unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle() as _) != 0 }
}

fn resume_main_thread(child: &Child) -> bool {
    let thread = child.main_thread_handle();
    unsafe { ResumeThread(thread.as_raw_handle() as _) != u32::MAX }
}

pub fn run_node(entry: PathBuf, arguments: Vec<OsString>) -> Option<u32> {
    clear_standard_handle_inheritance();
    install_console_handler();
    let job = create_job();
    let flags = if job.is_some() { CREATE_SUSPENDED } else { 0 };
    let mut child = Command::new("node")
        .arg(entry)
        .args(arguments)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .creation_flags(flags)
        .spawn()
        .ok()?;
    if let Some(job) = &job {
        let _node_may_run_without_job = assign_job(job, &child);
    }
    if flags != 0 && !resume_main_thread(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Some(1);
    }
    let Ok(status) = child.wait() else {
        return Some(1);
    };
    Some(status.code().unwrap_or(1) as u32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::ffi::OsStringExt;

    #[test]
    fn invalid_handles_do_not_become_owned_handles() {
        assert!(Handle::new(std::ptr::null_mut()).is_none());
        assert!(Handle::new(INVALID_HANDLE_VALUE).is_none());
    }

    #[test]
    fn a_verbatim_drive_prefix_becomes_an_ordinary_drive_prefix() {
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\C:\directory\file.txt")),
            PathBuf::from(r"C:\directory\file.txt")
        );
    }

    #[test]
    fn a_verbatim_unc_prefix_becomes_an_ordinary_unc_prefix() {
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\UNC\server\share\directory\file.txt")),
            PathBuf::from(r"\\server\share\directory\file.txt")
        );
    }

    #[test]
    fn ordinary_paths_are_returned_unchanged() {
        for path in [
            r"C:\directory\file.txt",
            r"\\server\share\directory\file.txt",
            r"directory\file.txt",
        ] {
            assert_eq!(
                without_verbatim_prefix(Path::new(path)),
                PathBuf::from(path)
            );
        }
    }

    #[test]
    fn non_unicode_components_survive_verbatim_prefix_conversion() {
        let name = OsString::from_wide(&[0xd800]);
        let mut verbatim = PathBuf::from(r"\\?\C:\");
        verbatim.push(&name);
        let mut ordinary = PathBuf::from(r"C:\");
        ordinary.push(&name);
        assert_eq!(without_verbatim_prefix(&verbatim), ordinary);
    }
}

use std::fs;
use std::io::Read;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::ptr;
use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    DACL_SECURITY_INFORMATION, EqualSid, GetFileSecurityW, GetSecurityDescriptorOwner,
    GetTokenInformation, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    SID_AND_ATTRIBUTES, TOKEN_GROUPS, TOKEN_OWNER, TOKEN_QUERY, TOKEN_USER, TokenGroups,
    TokenOwner, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_GENERIC_READ, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
    FILE_SHARE_WRITE, FILE_TYPE_DISK, GetFileInformationByHandle, GetFileType, OPEN_EXISTING,
    READ_CONTROL,
};
use windows_sys::Win32::System::SystemServices::{SE_GROUP_OWNER, SE_GROUP_USE_FOR_DENY_ONLY};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

struct WindowsIdentity {
    sid: String,
    aliases: Vec<String>,
    default_owner_group: Option<String>,
}

struct SecurityInfo {
    owner: String,
    descriptor: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct EntryIdentity {
    volume: u32,
    index: u64,
}

fn wide_text(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn wide_path(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

unsafe fn take_wide_string(pointer: windows_sys::core::PWSTR) -> Option<String> {
    if pointer.is_null() {
        return None;
    }
    let mut length = 0usize;
    while unsafe { *pointer.add(length) } != 0 {
        length += 1;
    }
    let text = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(pointer, length) });
    unsafe { LocalFree(pointer.cast()) };
    Some(text)
}

unsafe fn sid_text(sid: PSID) -> Option<String> {
    if sid.is_null() {
        return None;
    }
    let mut text: windows_sys::core::PWSTR = ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return None;
    }
    unsafe { take_wide_string(text) }
}

fn token_information(token: windows_sys::Win32::Foundation::HANDLE, kind: i32) -> Option<Vec<u8>> {
    let mut needed = 0u32;
    unsafe {
        GetTokenInformation(token, kind, ptr::null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return None;
    }
    let mut buffer = vec![0u8; needed as usize];
    let ok = unsafe {
        GetTokenInformation(token, kind, buffer.as_mut_ptr().cast(), needed, &mut needed)
    };
    if ok == 0 {
        return None;
    }
    buffer.truncate(needed as usize);
    Some(buffer)
}

fn token_identity() -> Option<WindowsIdentity> {
    let mut token = ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let result = (|| {
        let user_buffer = token_information(token, TokenUser)?;
        let user = unsafe { ptr::read_unaligned(user_buffer.as_ptr().cast::<TOKEN_USER>()) };
        let sid = unsafe { sid_text(user.User.Sid) }?;
        let owner_buffer = token_information(token, TokenOwner)?;
        let owner = unsafe { ptr::read_unaligned(owner_buffer.as_ptr().cast::<TOKEN_OWNER>()) };
        let owner_text = unsafe { sid_text(owner.Owner) }?;
        let mut default_owner_group = None;
        if owner_text != sid {
            let groups_buffer = token_information(token, TokenGroups)?;
            let count =
                unsafe { ptr::read_unaligned(groups_buffer.as_ptr().cast::<u32>()) } as usize;
            let first = std::mem::offset_of!(TOKEN_GROUPS, Groups);
            let stride = std::mem::size_of::<SID_AND_ATTRIBUTES>();
            if first + count.saturating_mul(stride) <= groups_buffer.len() {
                for index in 0..count {
                    let entry = unsafe {
                        ptr::read_unaligned(
                            groups_buffer
                                .as_ptr()
                                .add(first + index * stride)
                                .cast::<SID_AND_ATTRIBUTES>(),
                        )
                    };
                    let owner_mask = SE_GROUP_OWNER | SE_GROUP_USE_FOR_DENY_ONLY;
                    if (entry.Attributes & owner_mask as u32) == SE_GROUP_OWNER as u32
                        && unsafe { EqualSid(entry.Sid, owner.Owner) } != 0
                    {
                        default_owner_group = Some(owner_text.clone());
                        break;
                    }
                }
            }
        }
        let mut aliases = Vec::new();
        for alias in ["SY", "LS", "NS", "LA"] {
            let source = wide_text(&format!("O:{alias}"));
            let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
            if unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    source.as_ptr(),
                    1,
                    &mut descriptor,
                    ptr::null_mut(),
                )
            } == 0
            {
                continue;
            }
            let mut owner_sid: PSID = ptr::null_mut();
            let mut defaulted = 0;
            if unsafe { GetSecurityDescriptorOwner(descriptor, &mut owner_sid, &mut defaulted) }
                != 0
                && unsafe { sid_text(owner_sid) }.as_deref() == Some(sid.as_str())
            {
                aliases.push(alias.to_owned());
            }
            unsafe { LocalFree(descriptor.cast()) };
        }
        Some(WindowsIdentity {
            sid,
            aliases,
            default_owner_group,
        })
    })();
    unsafe { CloseHandle(token) };
    result
}

fn owner_info(path: &Path) -> Option<String> {
    let name = wide_path(path);
    let mut buffer = vec![0u8; 65536];
    let mut needed = 0u32;
    if unsafe {
        GetFileSecurityW(
            name.as_ptr(),
            OWNER_SECURITY_INFORMATION,
            buffer.as_mut_ptr().cast(),
            buffer.len() as u32,
            &mut needed,
        )
    } == 0
    {
        return None;
    }
    let mut owner: PSID = ptr::null_mut();
    let mut defaulted = 0;
    if unsafe { GetSecurityDescriptorOwner(buffer.as_mut_ptr().cast(), &mut owner, &mut defaulted) }
        == 0
    {
        return None;
    }
    unsafe { sid_text(owner) }
}

fn security_info(path: &Path) -> Option<SecurityInfo> {
    let name = wide_path(path);
    let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
    let status = unsafe {
        GetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 || descriptor.is_null() {
        return None;
    }
    let result = (|| {
        let owner_text = owner_info(path)?;
        let mut text: windows_sys::core::PWSTR = ptr::null_mut();
        if unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor,
                1,
                DACL_SECURITY_INFORMATION,
                &mut text,
                ptr::null_mut(),
            )
        } == 0
        {
            return None;
        }
        let descriptor_text = unsafe { take_wide_string(text) }?;
        Some(SecurityInfo {
            owner: owner_text,
            descriptor: descriptor_text,
        })
    })();
    unsafe { LocalFree(descriptor.cast()) };
    result
}

fn private_acl(descriptor: &str, directory: bool, identity: &WindowsIdentity) -> bool {
    let Some(mut rest) = descriptor.strip_prefix("D:") else {
        return false;
    };
    if directory {
        let Some(after) = rest.strip_prefix('P') else {
            return false;
        };
        rest = after;
    } else if let Some(after) = rest.strip_prefix('P') {
        rest = after;
    }
    if let Some(after) = rest.strip_prefix("AI") {
        rest = after;
    }
    let trustees =
        std::iter::once(identity.sid.as_str()).chain(identity.aliases.iter().map(String::as_str));
    let mut trustees = trustees;
    trustees.any(|trustee| {
        if directory {
            rest == format!("(A;OICI;FA;;;{trustee})")
        } else {
            rest == format!("(A;;FA;;;{trustee})") || rest == format!("(A;ID;FA;;;{trustee})")
        }
    })
}

fn verify_static_type(path: &Path, directory: bool) -> Option<()> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink()
        || (directory && !metadata.file_type().is_dir())
        || (!directory && !metadata.file_type().is_file())
    {
        return None;
    }
    Some(())
}

fn verify_private_acl(path: &Path, directory: bool, identity: &WindowsIdentity) -> Option<()> {
    verify_static_type(path, directory)?;
    let security = security_info(path)?;
    let group_match = identity
        .default_owner_group
        .as_deref()
        .is_some_and(|group| security.owner == group);
    if security.owner != identity.sid && !group_match {
        return None;
    }
    if !private_acl(&security.descriptor, directory, identity) {
        return None;
    }
    Some(())
}

fn open_entry(
    path: &Path,
    access: u32,
    flags: u32,
) -> Option<(fs::File, BY_HANDLE_FILE_INFORMATION)> {
    let name = wide_path(path);
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            ptr::null(),
            OPEN_EXISTING,
            flags,
            ptr::null_mut(),
        )
    };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return None;
    }
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileType(handle) } != FILE_TYPE_DISK
        || unsafe { GetFileInformationByHandle(handle, &mut information) } == 0
    {
        unsafe { CloseHandle(handle) };
        return None;
    }
    let file = unsafe { fs::File::from_raw_handle(handle) };
    Some((file, information))
}

fn open_key(path: &Path) -> Option<(fs::File, BY_HANDLE_FILE_INFORMATION)> {
    open_entry(path, FILE_GENERIC_READ, FILE_FLAG_OPEN_REPARSE_POINT)
}

fn open_directory(path: &Path) -> Option<(fs::File, BY_HANDLE_FILE_INFORMATION)> {
    open_entry(
        path,
        READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
    )
}

fn entry_identity(information: &BY_HANDLE_FILE_INFORMATION) -> EntryIdentity {
    EntryIdentity {
        volume: information.dwVolumeSerialNumber,
        index: (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow),
    }
}

fn plain_file(information: &BY_HANDLE_FILE_INFORMATION) -> bool {
    information.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) == 0
        && information.nNumberOfLinks == 1
        && (u64::from(information.nFileSizeHigh) << 32) + u64::from(information.nFileSizeLow) <= 64
}

fn plain_directory(information: &BY_HANDLE_FILE_INFORMATION) -> bool {
    information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
        && information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

fn verify_directory(device_root: &Path, identity: &WindowsIdentity) -> Option<()> {
    verify_static_type(device_root, true)?;
    let (_first_file, first) = open_directory(device_root)?;
    if !plain_directory(&first) {
        return None;
    }
    verify_private_acl(device_root, true, identity)?;
    let (_second_file, second) = open_directory(device_root)?;
    if entry_identity(&first) != entry_identity(&second) || !plain_directory(&second) {
        return None;
    }
    Some(())
}

pub fn read_daemon_key(device_root: &Path, key_path: &Path) -> Option<Vec<u8>> {
    let identity = token_identity()?;
    verify_directory(device_root, &identity)?;
    let (file, first) = open_key(key_path)?;
    if !plain_file(&first) {
        return None;
    }
    verify_private_acl(key_path, false, &identity)?;
    let second = open_key(key_path)?;
    if entry_identity(&first) != entry_identity(&second.1) || !plain_file(&second.1) {
        return None;
    }
    let size = (u64::from(first.nFileSizeHigh) << 32) + u64::from(first.nFileSizeLow);
    let mut text = String::new();
    file.take(size).read_to_string(&mut text).ok()?;
    if text.len() != 64
        || !text
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return None;
    }
    let mut key = Vec::with_capacity(32);
    for index in 0..32 {
        key.push(u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).ok()?);
    }
    Some(key)
}

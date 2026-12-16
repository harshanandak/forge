use crate::daemon::decode_key;
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::mem::{offset_of, size_of};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::ptr::{self, null_mut};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, LocalFree};
use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::*;
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::{SystemServices::*, Threading::*};
type Sid = [u32; 17];
const FOLDER_ACCESS: u32 = FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | READ_CONTROL;
const FOLDER_SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;
const KEY_SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
const OPEN_FLAGS: u32 = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;

fn require(condition: bool) -> Option<()> {
    condition.then_some(())
}
struct Identity {
    user: Sid,
    default_owner: Sid,
    group: bool,
}

fn token_information(token: HANDLE, kind: i32) -> Option<(Vec<usize>, usize)> {
    let mut needed = 0u32;
    unsafe {
        GetTokenInformation(token, kind, null_mut(), 0, &mut needed);
    }
    require(needed != 0)?;
    let mut data = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
    let room = data.len() * size_of::<usize>();
    let raw = data.as_mut_ptr();
    let read = unsafe { GetTokenInformation(token, kind, raw.cast(), room as u32, &mut needed) };
    require(read != 0 && needed as usize <= room)?;
    Some((data, needed as usize))
}
fn copy_sid(source: PSID) -> Option<Sid> {
    require(!source.is_null())?;
    let length = unsafe { GetLengthSid(source) } as usize;
    require(length != 0 && length <= size_of::<Sid>())?;
    let mut copy = [0u32; 17];
    let target = copy.as_mut_ptr().cast::<u8>();
    unsafe { ptr::copy_nonoverlapping(source.cast(), target, length) };
    Some(copy)
}
fn sid(value: &Sid) -> PSID {
    value.as_ptr() as PSID
}
fn same_sid(left: PSID, right: PSID) -> bool {
    !left.is_null() && !right.is_null() && unsafe { EqualSid(left, right) } != 0
}

fn group_default_owner(token: HANDLE, user: PSID, owner: PSID) -> Option<bool> {
    if same_sid(user, owner) {
        return Some(false);
    }
    let (data, bytes) = token_information(token, TokenGroups)?;
    let start = offset_of!(TOKEN_GROUPS, Groups);
    let width = size_of::<SID_AND_ATTRIBUTES>();
    require(bytes >= start)?;
    let count = unsafe { ptr::read_unaligned(data.as_ptr().cast::<u32>()) } as usize;
    require(count <= (bytes - start) / width)?;
    let first = unsafe { (data.as_ptr() as *const u8).add(start) as *const SID_AND_ATTRIBUTES };
    let entries = unsafe { std::slice::from_raw_parts(first, count) };
    for entry in entries {
        if same_sid(entry.Sid, owner) {
            let mask = (SE_GROUP_OWNER | SE_GROUP_USE_FOR_DENY_ONLY) as u32;
            return Some(entry.Attributes & mask == SE_GROUP_OWNER as u32);
        }
    }
    Some(false)
}
fn identity_from_token(token: HANDLE) -> Option<Identity> {
    let (user_data, user_bytes) = token_information(token, TokenUser)?;
    let (owner_data, owner_bytes) = token_information(token, TokenOwner)?;
    require(user_bytes >= size_of::<TOKEN_USER>() && owner_bytes >= size_of::<TOKEN_OWNER>())?;
    let user = unsafe { (*user_data.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    let owner = unsafe { (*owner_data.as_ptr().cast::<TOKEN_OWNER>()).Owner };
    let group = group_default_owner(token, user, owner)?;
    Some(Identity {
        user: copy_sid(user)?,
        default_owner: copy_sid(owner)?,
        group,
    })
}
fn token_identity() -> Option<Identity> {
    let mut token = ptr::null_mut();
    require(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } != 0)?;
    let identity = identity_from_token(token);
    unsafe { CloseHandle(token) };
    identity
}

fn owner_decision(user: bool, default: bool, default_is_user: bool, group: bool) -> bool {
    user || (default && !default_is_user && group)
}
fn open(path: &Path, access: u32, share: u32, flags: u32) -> Option<File> {
    let mut options = OpenOptions::new();
    options
        .access_mode(access)
        .share_mode(share)
        .custom_flags(flags);
    options.open(path).ok()
}
fn information(file: &File) -> Option<BY_HANDLE_FILE_INFORMATION> {
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    (unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut information) } != 0)
        .then_some(information)
}
fn size(information: &BY_HANDLE_FILE_INFORMATION) -> u64 {
    (u64::from(information.nFileSizeHigh) << 32) | u64::from(information.nFileSizeLow)
}

fn verify_security(file: &File, directory: bool, identity: &Identity) -> Option<()> {
    let mut owner = ptr::null_mut();
    let mut dacl = ptr::null_mut();
    let mut sd = ptr::null_mut();
    let handle = file.as_raw_handle();
    let wanted = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let status = unsafe {
        GetSecurityInfo(
            handle as _,
            SE_FILE_OBJECT,
            wanted,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut sd,
        )
    };
    require(status == 0 && !sd.is_null())?;
    let result = (|| {
        let user = sid(&identity.user);
        let default = sid(&identity.default_owner);
        let owner_user = same_sid(owner, user);
        let owner_default = same_sid(owner, default);
        let default_user = same_sid(user, default);
        let allowed = owner_decision(owner_user, owner_default, default_user, identity.group);
        require(allowed && !dacl.is_null())?;
        let mut control = 0u16;
        let mut revision = 0u32;
        require(unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) } != 0)?;
        require(!directory || control & SE_DACL_PROTECTED != 0)?;
        require(unsafe { (*dacl).AceCount } == 1)?;
        let mut entry = ptr::null_mut();
        require(unsafe { GetAce(dacl, 0, &mut entry) } != 0 && !entry.is_null())?;
        let header = unsafe { &*entry.cast::<ACE_HEADER>() };
        let flags = u32::from(header.AceFlags);
        let inheritance = if directory {
            flags == OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
        } else {
            flags == 0 || flags == INHERITED_ACE
        };
        require(u32::from(header.AceType) == ACCESS_ALLOWED_ACE_TYPE && inheritance)?;
        let ace = unsafe { &*entry.cast::<ACCESS_ALLOWED_ACE>() };
        require(ace.Mask == FILE_ALL_ACCESS && same_sid(&raw const ace.SidStart as PSID, user))?;
        Some(())
    })();
    unsafe { LocalFree(sd.cast()) };
    result
}

pub fn read_key(root: &Path, path: &Path) -> Option<Vec<u8>> {
    let identity = token_identity()?;
    let folder = open(root, FOLDER_ACCESS, FOLDER_SHARE, OPEN_FLAGS)?;
    let folder_info = information(&folder)?;
    require(folder_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0)?;
    require(folder_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0)?;
    verify_security(&folder, true, &identity)?;
    let key = open(path, FILE_GENERIC_READ, KEY_SHARE, OPEN_FLAGS)?;
    let key_info = information(&key)?;
    require(
        key_info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) == 0,
    )?;
    require(key_info.nNumberOfLinks == 1 && size(&key_info) <= 64)?;
    verify_security(&key, false, &identity)?;
    let mut text = String::new();
    key.take(size(&key_info)).read_to_string(&mut text).ok()?;
    drop(folder);
    decode_key(&text)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_owner_decision_accepts_only_the_user_or_an_eligible_default_owner_group() {
        assert!(owner_decision(true, false, false, false));
        assert!(owner_decision(false, true, false, true));
        assert!(!owner_decision(false, false, false, true));
        assert!(!owner_decision(false, true, true, true));
        assert!(!owner_decision(false, true, false, false));
    }
}
